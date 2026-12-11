/* ── kit-chrome (prefix `ch-`): everything around the transcript ──
   The thread's status line and every rung of its ladder (`lib/thread/status.ts`,
   `phase.ts`, `thread-status.tsx`), the opening skeleton and the welcome, the
   inspector and its four tabs (Source Control, Agents, Details, Trace), and what
   floats over the thread: the turn rail, the scroll-to-end pill, the selection
   toolbar, the Aside window, the View options menu and the screen run band.

   Contracts kept: `o.working` / `o.tail` keep the root named `working`,
   `o.banner` the root named `banner`, `o.panel` the root named `ind-<tab>`; the
   flow is wrapped in `.ch-view[data-hide]` (kit-rows tags `vw-ts vw-tok vw-src
   vw-note vw-raw`); `s.draft` marks a brand-new thread for kit-composer. The
   voice call is kit-composer's.

   Classic script, after `shared-thread.js`. */
(function () {
  const I = TH.I
  const ic = TH.ic
  const D = TH.data
  const esc = TX.esc
  const STORY = TH.story

  const X = {
    wifiOff: ic('<path d="M12 20h.01M8.5 16.4a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 5-2.7M19 12.9a10 10 0 0 0-2.2-1.6M2 8.8a15 15 0 0 1 4.4-2.8M22 8.8a15 15 0 0 0-10.6-3.7M3 3l18 18"/>'),
    xCircle: ic('<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>'),
    trash: ic('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
    copy: ic('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'),
    sliders: ic('<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>'),
    cursor: ic('<path d="M9 4h6M9 20h6M12 4v16"/>'),
    quote: ic('<path d="M4 5h16v11H9l-5 4Z"/><path d="M9 9v2.5L8 13M14 9v2.5L13 13"/>'),
    aside: ic('<path d="M4 5h16v11H9l-5 4Z"/><path d="M8 9h8M8 12h5"/>'),
    target: ic('<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="1.6"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>'),
    refresh: ic('<path d="M20 12a8 8 0 0 1-14 5.3M4 12a8 8 0 0 1 14-5.3"/><path d="M18 3v4h-4M6 21v-4h4"/>'),
    cloud: ic('<path d="M7 18a4.5 4.5 0 0 1-.5-9A6 6 0 0 1 18 8a4 4 0 0 1 1 7.9"/><path d="M12 12v8M9 17l3 3 3-3"/>'),
    pull: ic('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>'),
    push: ic('<path d="M12 20V9M7 14l5-5 5 5M5 4h14"/>'),
    more: ic('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
    minus: ic('<path d="M5 12h14"/>'),
    undo: ic('<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>'),
    archive: ic('<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10h14V9M10 13h4"/>'),
    split: ic('<path d="M6 3v6a6 6 0 0 0 6 6 6 6 0 0 1 6 6M18 3v6a6 6 0 0 1-3 5.2"/>'),
    bot: ic('<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 4v4M9.5 13h.01M14.5 13h.01"/>'),
    folder: ic('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>'),
    plug: ic('<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0Z"/><path d="M12 17v4"/>'),
    gauge: ic('<path d="M4 18a8 8 0 1 1 16 0"/><path d="m12 14 4-5"/>'),
    coins: ic('<ellipse cx="9" cy="7" rx="5" ry="2.5"/><path d="M4 7v4c0 1.4 2.2 2.5 5 2.5s5-1.1 5-2.5V7M10 16.6c.9.3 1.9.4 3 .4 2.8 0 5-1.1 5-2.5v-4"/>'),
    hide: ic('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16M8 10l2 2-2 2"/>'),
    keys: ic('<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/>'),
    browse: ic('<path d="M4 6h16M8 12h12M12 18h8"/>'),
    board: ic('<rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="10" rx="1.5"/><rect x="17" y="4" width="4" height="13" rx="1.5"/>'),
    rows: ic('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
    timeline: ic('<path d="M4 7h8M8 12h10M6 17h7"/>'),
    chart: ic('<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/><path d="M10 6.5h4a3 3 0 0 1 3 3V14"/>'),
  }
  const spin = '<i class="ax-spin"></i>'

  /* ── The ladder: every status the thread's foot can say ── */
  const TROUBLE = [
    "new thread", "starting", "reviving", "loading", "replaying", "attaching", "sending",
    "reconnecting", "parked", "failed", "trashed", "archived",
    "retrying", "paused", "waiting", "held", "turn failed", "not installed",
  ]
  const PHASE = {
    read: "Reading through the code", search: "Searching the project", edit: "Making changes", delete: "Removing files",
    move: "Moving files around", execute: "Running a command", fetch: "Looking something up online", think: "Thinking it through",
  }
  const LABEL = {
    reconnecting: "Connection status", parked: "Connection status", failed: "Connection status", trashed: "Connection status",
    archived: "Agent stopped", held: "Turn held", retrying: "Agent retrying", sending: "Sending message", working: "Agent working",
    waiting: "Agent working", "turn-failed": "Turn failed", background: "Workflow running",
  }
  const RECOVER = { reconnect: "Reconnecting…", revive: "Reviving…", restore: "Restoring…" }
  const OVERLOADED = 'Overloaded\n\n{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
  const SLOW_OPEN = "Still connecting. The server hasn't sent this thread's history yet."

  const secsOf = (c) => {
    const m = /^(\d+):(\d+)$/.exec(c || "")
    return m ? +m[1] * 60 + +m[2] : 0
  }
  const dur = (sec) => (sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`)
  /* What the settled turns before each one ran: the runtime's "total". */
  const BEFORE = { a: 0, b: 21, c: 200 }
  const runtime = (t) => {
    if (!t || !t.clock) return ""
    const n = secsOf(t.clock)
    const b = BEFORE[t.id] || 0
    return b ? `${dur(n)} · ${dur(n + b)} total` : dur(n)
  }
  const wrapIndex = (vi, n) => ((((vi | 0) % n) + n) % n)
  const clockAt = (sec) => {
    const s = 14 * 3600 + 2 * 60 + sec
    const p = (n) => String(n).padStart(2, "0")
    return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`
  }
  const fk = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n))

  /** A status: where it sits (`opening`, `thread` over the composer, `turn`
      where the turn is), the app's kind (`app`), tone, headline and its body. */
  function statusOf(tr, vi, s) {
    const ran = s.live ? runtime(s.live) : ""
    const pickV = (labels) => wrapIndex(vi, labels.length)
    const turn = (st) => Object.assign({ place: "turn", trail: ran }, st)
    switch (tr) {
      case "starting": {
        const variants = ["With a message", "Without"]
        const k = pickV(variants)
        return {
          place: "thread", app: "starting", tone: "progress", wait: true, cancellable: true, variants, vi: k,
          headline: k === 0 ? "Sending your message - Starting the agent…" : "Starting the agent…",
          detail: (k === 0 ? "Your message is safe and will be delivered as soon as the agent is ready. " : "") +
            "The agent is a separate program, and the server is launching it now. Setting up a brand-new thread is the slowest part, and it only happens once.",
          slow: "Still starting. The first launch of an agent can take a while.",
        }
      }
      case "reviving": {
        const variants = ["Revive", "Settings change"]
        const k = pickV(variants)
        return k === 0
          ? {
              place: "thread", app: "reviving", tone: "progress", wait: true, cancellable: true, variants, vi: k,
              headline: "Waking the agent back up…",
              detail: "This thread's agent was shut down while idle to free resources (a server restart does the same). Your conversation is saved: the agent is starting again and catching up on it, then you can carry on.",
              slow: "Still restarting. Starting the agent again can take a while.",
            }
          : {
              place: "thread", app: "reviving", tone: "progress", wait: true, variants, vi: k,
              headline: "Applying your change…", note: "Shown after 450ms, with no Cancel: a settings restart is the server's.",
              detail: "The agent only reads this setting when it starts, so it is restarting with your change. Your conversation is saved, and the thread will come back exactly where you left it.",
              slow: "Still applying. Restarting the agent can take a while.",
            }
      }
      case "loading":
        return {
          place: "opening", app: "loading", tone: "progress", wait: true,
          headline: "Opening this conversation…",
          detail: "Fetching the saved transcript from the server. You can read it without a running agent, so nothing needs to start yet.",
          slow: SLOW_OPEN,
        }
      case "replaying": {
        const variants = ["Long replay", "Nearly done", "Short replay"]
        const k = pickV(variants)
        return {
          place: "opening", app: "replaying", tone: "progress", wait: true, variants, vi: k,
          headline: "Restoring the conversation…",
          detail: "Putting the conversation back together from the server's record, oldest message first. Long conversations take a little longer.",
          slow: SLOW_OPEN,
          bar: [{ done: 1210, total: 1840 }, { done: 1839, total: 1840 }, { done: 80, total: 120 }][k],
        }
      }
      case "attaching":
        return {
          place: "thread", app: "attaching", tone: "progress", wait: true,
          headline: "Going live…",
          detail: "The transcript is up to date. Almost done: the live connection is opening so new messages appear as the agent writes them.",
          slow: SLOW_OPEN,
        }
      case "sending":
        return turn({ app: "sending", tone: "progress", headline: "Sending your message…", detail: "Waiting for the server to accept this message." })
      case "reconnecting": {
        const variants = ["First attempt", "Attempt 3 of 8", "Server restarting", "Offline"]
        const k = pickV(variants)
        const dropped = "The connection to this thread dropped. The agent is unaffected."
        return {
          place: "thread", app: "reconnecting", tone: "info", variants, vi: k,
          headline: k === 2 ? "The server is restarting" : "Reconnecting…",
          detail: [
            `${dropped} Next attempt in 2s.`,
            `Attempt 3 of 8. ${dropped} Next attempt in 9s.`,
            "Your agent keeps running and this thread reconnects by itself the moment the server is back.",
            "You are offline. This reconnects as soon as the network is back.",
          ][k],
          actions: [{ kind: "reconnect", label: "Reconnect now" }],
        }
      }
      case "parked": {
        const variants = ["Server not answering", "Offline"]
        const k = pickV(variants)
        return {
          place: "thread", app: "parked", tone: "error", variants, vi: k, trail: "since 14:02:11",
          headline: "Can't reach the server",
          detail: k === 0
            ? "The server isn't answering. Your conversation is safe. We'll keep trying and reconnect automatically once it's back, or you can retry now. Next attempt in 30s."
            : "You are offline. This reconnects as soon as the network is back.",
          actions: [{ kind: "reconnect", label: "Retry now" }],
        }
      }
      case "failed": {
        const variants = ["Taken over", "Agent not running", "Stopped unexpectedly", "Lost connection", "No recovery"]
        const k = pickV(variants)
        const saved = "Your conversation is saved. Revive the agent to pick up where you left off."
        const lost = "The server may have restarted or the network dropped. Your conversation is safe; reconnecting picks the thread back up."
        return Object.assign({ place: "thread", app: "failed", tone: "error", variants, vi: k }, [
          { headline: "This connection was taken over", detail: "Another device or tab opened this thread, so this one was disconnected. Reconnect to use it here again.", actions: [{ kind: "reconnect", label: "Reconnect" }] },
          { headline: "This thread's agent isn't running", detail: saved, more: "close 4004: session not found on this server", actions: [{ kind: "revive", label: "Revive" }] },
          { headline: "The agent stopped unexpectedly", detail: saved, more: "close 4001: the agent process exited with code 137 (SIGKILL)", actions: [{ kind: "revive", label: "Revive" }] },
          { headline: "Lost the connection to the server", detail: lost, actions: [{ kind: "reconnect", label: "Reconnect" }] },
          { headline: "Lost the connection to the server", detail: lost, more: "HTTP 500 from GET /api/sessions/b/replay" },
        ][k])
      }
      case "trashed":
        return {
          place: "thread", app: "trashed", tone: "error",
          headline: "This thread is in Trash", detail: "Restore it from Trash to open it and keep working.",
          actions: [{ kind: "restore", label: "Restore" }],
        }
      case "archived":
        return { place: "thread", app: "archived", tone: "info", headline: "Agent stopped", detail: "Send a message to restart the agent and continue this conversation." }
      case "retrying": {
        const variants = ["Attempt 2 of 3", "Attempt 3 of 3"]
        const k = pickV(variants)
        return turn({
          app: "retrying", tone: "warn", variants, vi: k, headline: "Request failed, trying again",
          detail: "The provider is overloaded (529). The same request goes out again after a short wait.",
          retry: { attempt: k + 2, of: 3, secs: k ? 9 : 4 }, more: OVERLOADED,
          note: "Said from attempt 2: a first retry is a pause nobody waited through.",
        })
      }
      case "paused":
        return turn({ app: "held", tone: "info", headline: "Paused" })
      case "waiting": {
        const variants = ["Approval", "Question"]
        const k = pickV(variants)
        return turn({ app: "waiting", tone: "progress", variants, vi: k, headline: k ? "Waiting for your answer" : "Waiting for your approval" })
      }
      case "held":
        return turn({ app: "held", held: true, tone: "warn", headline: "Turn held", reason: "Overloaded (529)", more: OVERLOADED })
      case "turn failed": {
        const variants = ["Error, with an attachment", "Stopped early", "Notice"]
        const k = pickV(variants)
        return Object.assign({ place: "turn", app: "turn-failed", variants, vi: k }, [
          {
            tone: "error", headline: "The request was too large for the model",
            detail: "The attachment went inline and the prompt passed the context window. Retrying as file paths sends a pointer instead.",
            more: '400 context_length_exceeded\n\n{"error":{"type":"invalid_request_error","message":"prompt is too long: 214381 tokens > 200000 maximum"}}',
            actions: [{ kind: "retry", label: "Retry (text only)" }, { kind: "retryAsPaths", label: "Retry as file paths" }, { kind: "dismiss", label: "Dismiss" }],
          },
          {
            tone: "warn", headline: "The turn stopped before it finished",
            detail: "The model reached its output limit. Continue picks up from the last complete step.",
            actions: [{ kind: "continue", label: "Continue" }, { kind: "retry", label: "Retry" }, { kind: "dismiss", label: "Dismiss" }],
          },
          {
            tone: "info", headline: "Turn cancelled",
            detail: "You stopped the turn. Everything it finished is kept.",
            actions: [{ kind: "retry", label: "Retry" }, { kind: "dismiss", label: "Dismiss" }],
          },
        ][k])
      }
      case "not installed":
        return {
          place: "turn", app: "turn-failed", tone: "warn",
          headline: "Codex is not installed (missing codex-acp)",
          detail: "The ask could not start its agent on this server.",
          install: "npm install -g @agentclientprotocol/codex-acp",
          actions: [{ kind: "settings", label: "Open Agents settings" }, { kind: "retry", label: "Retry" }, { kind: "dismiss", label: "Dismiss" }],
        }
      default:
        return null
    }
  }

  /** Work that outlived the turn: the thread is not done. */
  const backgroundOf = (vi) => {
    const variants = ["A workflow", "Two agents", "An ask"]
    const k = wrapIndex(vi, variants.length)
    const asked = "This turn is over; the agent it asked is not. Its work is in the transcript above, and its answer comes back as a new turn."
    const run = "This turn is over; the workflow it launched is not. Its steps are in the transcript above, and this line goes when the run ends."
    return {
      app: "background", tone: "progress", variants, vi: k,
      headline: ["ship-change is still running", "2 agents still running", "Codex is still working"][k],
      detail: k === 2 ? asked : run,
    }
  }

  /** What the live turn is doing now: `workingMessage`, read off the story's turn. */
  const workingOf = (t, s) => {
    if (!t) return { app: "working", tone: "progress", headline: "Working on it" }
    const base = { tone: "progress", trail: runtime(t) }
    if (t.now === "Sending") return Object.assign(base, { app: "sending", headline: "Sending your message…", detail: "Waiting for the server to accept this message." })
    const cur = t.cur
    if (cur && cur.state === "awaiting") return Object.assign(base, { app: "waiting", headline: "Waiting for your approval" })
    const say = (headline) => Object.assign(base, { app: "working", headline })
    if (cur && cur.t === "thought") return say("Thinking it through")
    if (cur) return say(PHASE[cur.k] || "Working on it")
    if (t.writing) return say("Writing a reply")
    if (!t.events || !t.events.length) return say("Reading your message")
    const out = s ? s.agents.filter((a) => a.state === "running").length + (s.run && !s.run.settled ? s.run.live.length : 0) : 0
    if (out > 1) return say(`${out} agents running`)
    if (t.plan && t.plan.some((td) => td.active)) return say("Working through the plan")
    return say(out ? "Working on it" : "Thinking it through")
  }
  const headOf = (e) =>
    e.t === "thought" ? "Thinking it through"
    : e.t === "prose" ? "Writing a reply"
    : e.t === "step" ? (e.state === "awaiting" ? "Waiting for your approval" : PHASE[e.k] || "Working on it")
    : e.t === "workers" ? "2 agents running"
    : e.t === "run" ? "Working on it" : ""

  /* ── View options: the reader's, device-local; one ui key for the switches ──
     Prototype defaults show token readings and status detail, which the app's
     defaults hide, and wrap code, which the app does not: the features are the
     point here, and an unwrapped line must not push a 420px panel sideways. */
  const BOOL = {
    wide: [false, "Wide column", "column"], dense: [false, "Compact density", "column"], wrap: [true, "Wrap code", "column"],
    split: [false, "Split diffs", "column"], div: [false, "Turn dividers", "column"], ts: [true, "Timestamps", "column"], rail: [true, "Turn rail", "column"],
    group: [false, "Group the agent's steps", "tools"], opengrp: [true, "Keep the running group open", "tools"], par: [true, "Group parallel calls", "tools"],
    answers: [false, "Answers only", "tools"], cmd: [true, "Show the command", "tools"], tdetail: [false, "Expand tool output", "tools"],
    edits: [false, "Expand edits by default", "tools"], raw: [false, "Raw tool data", "tools"],
    tstep: [true, "Thinking as a step", "think"], think: [true, "Open while streaming", "think"], tfull: [false, "Full height thinking", "think"],
    shell: [true, "Show ! commands", "think"], gshell: [false, "Group ! commands", "think"], xshell: [false, "Expand ! command output", "think"],
    tok: [true, "Token usage", "read"], src: [true, "Sources", "read"], srcfirst: [false, "On the first row", "read"], note: [true, "Setting changes", "read"],
    detail: [true, "Status detail", "read"], qfold: [true, "Fold queued messages", "read"], follow: [true, "Follow the stream", "read"],
    calm: [false, "Calm motion", "motion"], ring: [false, "Gradient steering ring", "motion"],
  }
  const CYCLE = {
    tl: ["Tool call layout", "tools", ["timeline", "rail", "branch"]],
    burst: ["Parallel call window", "tools", ["250ms", "500ms", "1s", "off"]],
    gap: ["Show waits between steps", "tools", ["1s", "3s", "10s", "off"]],
    peek: ["Subagent activity", "think", ["live", "always", "off"]],
    speed: ["Streaming speed", "motion", ["natural", "quick", "instant", "gentle"]],
    effect: ["Streaming effect", "motion", ["sweep", "fade", "typewriter", "shimmer", "rise", "blur", "glow", "highlight", "wave", "none"]],
    fx: ["While a turn runs", "motion", ["smoke", "orbit", "aurora", "spectrum", "embers", "sonar", "none"]],
    scope: ["Where it is drawn", "motion", ["composer", "screen", "both"]],
  }
  const VARIANTS = { timeline: ["default", "compact", "minimal"], rail: ["default"], branch: ["commits", "fork", "hollow"] }
  const SECTIONS = [["column", "Column"], ["tools", "Tool rows"], ["think", "Thinking, shell, subagents"], ["read", "Readings"], ["motion", "Motion"], ["keys", "Keys and gestures"]]
  const SCREEN_FX = ["smoke", "aurora", "spectrum", "embers"]
  const KEYS = [
    ["Esc", "Decline a question, reject a permission, or stop the turn; stopping takes the newest queued message back into an empty composer"],
    ["1-9", "Pick an option on the oldest pending permission"],
    ["Enter", "Give a pending permission its primary yes"],
    ["Cmd/Ctrl+Shift+C", "Copy last reply"],
    ["Cmd/Ctrl+End", "Jump to bottom"],
    ["Alt+P", "Pin or unpin thread"],
    ["Unbound", "Fork thread: assign a chord in Settings"],
    ["Alt+U", "Mute or unmute the microphone, during a voice call"],
  ]

  /* ── The story's extra matter ── */
  const EARLIER = [
    { user: "Map the journal: who appends, who reads.", reply: "The bridge appends; coalescedPage and the replay read." },
    { user: "", reply: "That screenshot shows the replay meter stuck at 99%." },
    { user: "Why is the replay meter capped at 99%?", reply: "It never claims done before caught_up arrives; the cap keeps it honest." },
    { user: "Does seq ever get renumbered?", reply: "No. Seq gets gaps and is never renumbered, so readers move by seq." },
    { user: "List the journal tests that exist today.", reply: "Three: appends in order, coalesces an open turn, and resume from a cursor." },
    { user: "Sketch journal compaction in a plan doc.", reply: "Written to docs/plans/journal-compaction.md: rewrite closed turns at the run's last seq." },
  ]
  const PASSAGE = "merged when they are read, never at append"
  const ASIDE_TITLE = "Merge on read, not at append"
  const THREAD_TITLE = "Compact closed turns in the journal"

  /* ── The story: the State toggle walks the whole ladder ── */
  const trouble = STORY.toggles.find((t) => t.id === "trouble")
  if (trouble) {
    trouble.values = TROUBLE
    trouble.title = "Every thread status: a new thread, the opening waits, the connection states, Trash, archived, and the turn's own (sending, retrying, paused, waiting, held, failed, not installed)"
  }
  STORY.keep.push(
    "ch-vo", "ch-vo-open", "ch-vo-sec", "ch-c-tl", "ch-c-tv", "ch-c-burst", "ch-c-gap", "ch-c-peek", "ch-c-speed", "ch-c-effect", "ch-c-fx", "ch-c-scope",
    "ch-var", "ch-scm", "ch-agv", "ch-agf", "ch-trv", "ch-trt", "ch-aside", "ch-asent", "ch-wake", "ch-wel"
  )

  /* The paint's state, for `o.working`, which pages hand only a turn. */
  let cur = null
  const baseState = STORY.state
  STORY.state = (S) => {
    const s = baseState(S)
    const tr = S.flags.trouble || ""
    const vi = +(S.ui["ch-var"] || 0)
    s.tail = null
    s.banner = null
    s.opening = false
    s.draft = false
    if (tr === "new thread") {
      /* A draft: no row, no agent, nothing running. The turns stay on the
         object (pages read the newest one); the flow draws the welcome. */
      Object.assign(s, {
        draft: true, live: null, run: null, agents: [], turnActive: false, background: false, paused: false,
        changes: [], editing: false, calls: 0, notices: [], context: 0, staged: null,
        composer: Object.assign({}, s.composer, { text: null, files: [], suggest: null, queue: [], stop: false, placeholder: "Reply…" }),
      })
    } else if (tr) {
      const st = statusOf(tr, vi, s)
      if (st && st.place === "opening") s.opening = st
      else if (st && st.place === "thread") s.banner = st
      else if (st) {
        /* `kind` is what pages read; `app` is the ladder's own name. */
        s.tail = Object.assign({}, st, { kind: tr })
        if (tr === "paused" && s.turnActive) s.paused = true
        if (tr === "turn failed" && st.vi === 0) s.context = 91
      }
    }
    s.trouble = tr
    cur = s
    return s
  }
  const baseClear = STORY.actions.clear
  STORY.actions.clear = (S, setBeat, arg) => {
    baseClear(S, setBeat, arg)
    delete S.ui["ch-busy"]
    delete S.ui["ch-more"]
  }

  /* The kit: helpers, and the parts the slots below draw with. */
  let K = null
  TH.kits.push((o, h) => {
    /* ── View options, read ── */
    const opts = () => {
      const flipped = h.ui("ch-vo", "").split(".").filter(Boolean)
      const out = {}
      Object.keys(BOOL).forEach((k) => (out[k] = flipped.includes(k) ? !BOOL[k][0] : BOOL[k][0]))
      Object.keys(CYCLE).forEach((k) => {
        const v = h.ui("ch-c-" + k, "")
        out[k] = CYCLE[k][2].includes(v) ? v : CYCLE[k][2][0]
      })
      const tv = h.ui("ch-c-tv", "")
      out.tv = VARIANTS[out.tl].includes(tv) ? tv : VARIANTS[out.tl][0]
      return out
    }
    const flip = (id) => {
      const list = h.ui("ch-vo", "").split(".").filter(Boolean)
      const next = list.includes(id) ? list.filter((x) => x !== id) : list.concat(id)
      return `ch-vo=${next.join(".")}`
    }

    /* ── The status line and its body ── */
    const markOf = (st) => {
      const m = {
        waiting: [I.ask, "warn"], retrying: [I.retry, "warn spin"], reconnecting: [X.wifiOff, "warn"], parked: [X.wifiOff, "bad"],
        failed: [X.xCircle, "bad"], trashed: [X.trash, "dim"], archived: [I.power, "dim"], held: [I.pause, "dim"],
        background: [I.flow, "pri"], sending: [I.up, "pri"],
        "turn-failed": st.tone === "error" ? [X.xCircle, "bad"] : [I.alert, "warn"],
      }[st.app]
      return m ? `<span class="ch-mk" data-m="${m[1]}">${m[0]}</span>` : '<span class="orb"></span>'
    }
    const copyBtn = () => `<button type="button" class="ch-copy" data-ui="ch-copied=1">${X.copy}${h.ui("ch-copied", "") === "1" ? "Copied" : "Copy"}</button>`
    const pill = (a, st) => {
      if (RECOVER[a.kind]) {
        const busy = h.ui("ch-busy", "") === st.app
        return busy
          ? `<button type="button" class="ch-pill" data-act="clear" aria-busy="true">${spin}${RECOVER[a.kind]}</button>`
          : `<button type="button" class="ch-pill" data-ui="ch-busy=${st.app}">${I.retry}${esc(a.label)}</button>`
      }
      if (a.kind === "settings") return `<button type="button" class="ch-pill" title="Opens Settings, Agents">${I.gear}${esc(a.label)}</button>`
      const icon = { continue: I.play, retry: I.retry, retryAsPaths: I.clip }[a.kind] || ""
      return `<button type="button" class="ch-pill${a.kind === "dismiss" ? " ch-ghost" : ""}" data-act="clear">${icon}${esc(a.label)}</button>`
    }
    /* What only a prototype needs: a variant to pick, a clock to move. */
    const protoRow = (st) => {
      const out = []
      if (st.variants && st.variants.length > 1)
        out.push(st.variants.map((label, i) => `<button type="button" data-ui="ch-var=${i}" aria-pressed="${i === st.vi}">${esc(label)}</button>`).join(""))
      if (st.wait) {
        const sim = h.ui("ch-sim", "0")
        out.push(["0", "6", "10"].map((v) => `<button type="button" data-ui="ch-sim=${v}" aria-pressed="${sim === v}">${v === "0" ? "Just now" : `After ${v}s`}</button>`).join(""))
      }
      return out.length ? `<div class="ch-proto" title="Prototype only: not part of the app">${out.join("<i></i>")}</div>` : ""
    }
    const body = (st) => {
      const vo = opts()
      const sim = +h.ui("ch-sim", "0")
      const out = []
      if (st.retry)
        out.push(`<div class="ch-st-meta"><span class="ch-chip">Attempt ${st.retry.attempt} of ${st.retry.of}</span><span>Next try in ${st.retry.secs}s</span></div>`)
      if (st.bar && st.bar.total >= 400) {
        const pct = Math.min(99, Math.floor((st.bar.done / st.bar.total) * 100))
        out.push(`<div class="ch-st-bar"><span class="ch-prog"><i style="width:${pct}%"></i></span><span>${pct}%</span></div>`)
      }
      if (vo.detail && st.detail)
        out.push(`<p class="ch-st-detail">${esc(st.detail)}${st.slow && st.wait && sim >= 6 ? `<span>${esc(st.slow)}</span>` : ""}</p>`)
      if (st.install) out.push(`<code class="ch-st-install">${esc(st.install)}</code>`)
      const acts = st.actions || []
      const showCopy = st.tone === "error" || st.app === "turn-failed" || !!st.more
      const open = h.ui("ch-more", "") === "1"
      if (acts.length || showCopy || st.more)
        out.push(`<div class="ch-st-acts">${st.more ? `<button type="button" class="ch-fold" data-ui="ch-more=${open ? "" : "1"}" aria-expanded="${open}">${I.chev}${open ? "Hide details" : "Show details"}</button>` : ""}${acts.map((a) => pill(a, st)).join("")}${showCopy ? copyBtn() : ""}</div>`)
      if (st.more && open) out.push(`<pre class="ch-st-more">${esc(st.more)}</pre>`)
      if (st.cancellable && sim >= 10)
        out.push(`<div class="ch-st-meta"><span>Waiting 0:12</span><button type="button" class="ax-btn" data-act="clear">Cancel</button></div>`)
      if (st.note) out.push(`<p class="ch-st-note">${esc(st.note)}</p>`)
      const p = protoRow(st)
      if (p) out.push(p)
      return out.length ? `<div class="ch-st-body">${out.join("")}</div>` : ""
    }
    const logOf = (t, last) => {
      const heads = t ? ["Sending your message…", "Reading your message"] : []
      ;((t && t.events) || []).forEach((e) => {
        const x = headOf(e)
        if (x && heads[heads.length - 1] !== x) heads.push(x)
      })
      if (last && heads[heads.length - 1] !== last) heads.push(last)
      const span = Math.max(heads.length, t ? secsOf(t.clock) : heads.length)
      return heads.slice(-50).map((text, i, all) => ({ at: clockAt(Math.round((i * span) / all.length)), text })).reverse()
    }
    /** The one line: a mark, the sentence, the runtime; a click folds the events log. */
    const line = (st, name) => {
      const open = h.ui("ch-log", "") === "1"
      const live = st.tone === "progress"
      const text = st.app === "working" || st.app === "waiting" ? `${st.headline.replace(/[.…]+$/, "")}…` : st.headline
      const log = open
        ? `<ul class="ch-log">${logOf(cur && cur.live, st.headline).map((e) => `<li><time>${e.at}</time><span>${esc(e.text)}</span></li>`).join("")}</ul>`
        : ""
      return `<div class="ch-st" data-tone="${st.tone}" data-kind="${st.app}"${name ? ` style="${h.vt(name)}"` : ""}>
        <button type="button" class="th-work ch-line" data-ui="ch-log=${open ? "" : "1"}" aria-expanded="${open}" aria-label="${esc(st.wait ? "Opening this thread" : LABEL[st.app] || "Agent status")}" title="${open ? "Hide events" : "Show events"}">${markOf(st)}<span class="ch-head${live ? " shimmer" : ""}">${esc(text)}</span>${st.trail ? `<span class="ax-clock">${esc(st.trail)}</span>` : ""}</button>
        ${log}${body(st)}
      </div>`
    }
    /** A turn held on a failure is a card, not a line (`InlineHeldTurn`). */
    const held = (st, name) => {
      const open = h.ui("ch-more", "") === "1"
      return `<div class="th-held ch-held" style="${h.vt(name)}">
        <div class="top">${I.pause}<span>Turn held</span><span class="ch-why">${esc(st.reason)}</span></div>
        <p>The turn stopped at its last finished step and kept everything before it. Change the model, then continue: nothing is re-run.</p>
        <div class="ch-st-acts"><button type="button" class="ch-fold" data-ui="ch-more=${open ? "" : "1"}" aria-expanded="${open}">${I.chev}${open ? "Hide details" : "Show details"}</button>${copyBtn()}</div>
        ${open ? `<pre class="ch-st-more">${esc(st.more)}</pre>` : ""}
        <div class="acts"><button type="button" class="ax-btn solid" data-ui="cfg=1">${X.sliders}Change model</button><button type="button" class="ax-btn" data-act="clear">${I.play}Continue</button><button type="button" class="ax-btn quiet ch-stop" data-act="clear">${I.stop}Stop</button></div>
      </div>`
    }

    o.working = (t) => line(workingOf(t, cur), "working")
    const baseTail = o.tail
    /* Where the turn is, the tail is `working`; at the foot of a thread whose
       turn is over it is its own thing, because a page may name its own
       post-turn surface `working` (t5's run tether). */
    o.tail = (s) => {
      if (!s.tail || !s.tail.headline) return baseTail(s)
      const name = s.live ? "working" : "ch-tail"
      return s.tail.held ? held(s.tail, name) : line(s.tail, name)
    }
    const baseBanner = o.banner
    o.banner = (s) => (!s.banner || !s.banner.headline ? baseBanner(s) : `<div class="ch-banner" style="${h.vt("banner", "morph")}">${line(s.banner, null)}</div>`)

    /* ── The flow's own parts ── */
    const skeleton = () => `<div class="ch-skel" aria-hidden="true"><div><i style="width:96px"></i><i style="width:40%"></i></div><div><i style="width:80px"></i><i style="width:100%"></i><i style="width:92%"></i><i style="width:60%"></i></div><i class="ch-skblk"></i></div>`
    const welcome = () => {
      const w = h.ui("ch-wel", "draft")
      const title = w === "ready" ? "Thread ready" : w === "custom" ? "Build signal triage with AI" : "What are we working on?"
      const text = w === "ready" ? "Send the first message - tool calls, plans and thinking stream in here as steps."
        : w === "custom" ? "Describe what should happen. Changes come back as proposals you apply to the canvas, then save."
        : "Nothing is running yet - the agent starts when you send the first message."
      const variants = [["draft", "Draft"], ["ready", "Thread ready"], ["landing", "Landing"], ["custom", "Custom"]]
      return `<div class="ch-welcome" data-w="${w}" style="${h.vt("ch-welcome", "morph")}">
        ${w === "landing" ? `<span class="ch-logo">${I.spark}</span>` : ""}
        <p class="ch-wt">${esc(title)}</p><p class="ch-wb">${esc(text)}</p>
        <div class="ch-proto" title="Prototype only: not part of the app">${variants.map(([id, label]) => `<button type="button" data-ui="ch-wel=${id}" aria-pressed="${id === w}">${label}</button>`).join("")}</div>
      </div>`
    }
    /* Far-off settled rows sleep as same-height empty boxes and wake on approach. */
    const dormant = () => {
      if (h.ui("ch-wake", "") === "1")
        return `<div class="ch-dorm" data-awake>${EARLIER.slice(3).map((e) => `<div class="ch-early"><p class="ch-q">${esc(e.user)}</p><p class="ch-a">${esc(e.reply)}</p></div>`).join("")}
          <div class="ch-proto"><button type="button" data-ui="ch-wake=">Scroll away: they sleep again</button></div></div>`
      return `<div class="ch-dorm">${[44, 70, 38].map((px) => `<button type="button" class="ch-zz" style="height:${px}px" aria-label="Earlier message" data-ui="ch-wake=1"></button>`).join("")}
        <div class="ch-proto"><span>3 earlier turns asleep; nearing one wakes them</span></div></div>`
    }
    /* The passage the selection toolbar and the aside ride: the first time it
       is in text (never inside a tag), or nowhere. */
    const inject = (html, rep) => {
      let from = 0
      for (;;) {
        const i = html.indexOf(PASSAGE, from)
        if (i < 0) return null
        if (html.lastIndexOf(">", i) >= html.lastIndexOf("<", i)) return html.slice(0, i) + rep + html.slice(i + PASSAGE.length)
        from = i + PASSAGE.length
      }
    }
    let injected = false
    const selBar = () =>
      `<span class="ch-qs"><button type="button" data-ui="ch-sel=asked">${X.quote}Ask about this</button><button type="button" data-ui="ch-aside=open" title="Ask in a new thread linked to this one (Cmd/Ctrl-click: open as tab)">${X.aside}Aside</button></span>`
    const passage = (html) => {
      injected = false
      const aside = h.ui("ch-aside", "")
      const sel = h.ui("ch-sel", "")
      let rep = null
      if (aside) rep = `<mark class="ch-mark" data-ch="aside" data-ui="ch-aside=open" title="Reopen the aside (Cmd/Ctrl-click: open as tab)">${PASSAGE}</mark>`
      else if (sel === "1") rep = `<mark class="ch-mark" data-ch="sel">${PASSAGE}</mark>${selBar()}`
      if (!rep) return html
      const out = inject(html, rep)
      injected = out !== null
      return out === null ? html : out
    }
    const endPill = (s, vo) => {
      const pin = h.ui("ch-pin", "")
      if (!pin && (vo.follow || !s.turnActive)) return ""
      return `<div class="ch-end-wrap"><button type="button" class="ch-end" data-ui="ch-pin=" aria-label="Scroll to end" title="Scroll to end">${I.down}</button></div>`
    }
    const flow = (s, v, baseFlow) => {
      const vo = opts()
      let inner
      injected = false
      if (s.draft) inner = welcome()
      else if (s.opening) inner = skeleton() + line(s.opening, "opening")
      else {
        inner = dormant() + passage(baseFlow(Object.assign({}, s, { opening: false }), v, h))
        if (s.tail && !s.live) inner += `<div class="ch-foot">${o.tail(s)}</div>`
        else if (!s.tail && s.background) inner += `<div class="ch-foot">${line(backgroundOf(+h.ui("ch-var", "0")), "ch-bg")}</div>`
      }
      inner += endPill(s, vo)
      const hide = ["ts", "tok", "src", "note", "raw"].filter((k) => !vo[k]).join(" ")
      const tools = ["group", "opengrp", "par", "answers", "cmd", "tdetail", "edits", "tstep", "think", "tfull", "shell", "gshell", "xshell", "srcfirst", "qfold"].filter((k) => vo[k]).join(" ")
      return `<div class="ch-view" data-hide="${hide}" data-density="${vo.dense ? "compact" : "default"}"${vo.wide ? " data-wide" : ""} data-wrap="${vo.wrap ? "on" : "off"}"${vo.calm ? " data-calm" : ""}${vo.split ? " data-split" : ""}${vo.div ? " data-dividers" : ""} data-tools="${tools}" data-layout="${vo.tl} ${vo.tv}" data-peek="${vo.peek}" data-speed="${vo.speed}" data-effect="${vo.calm ? "none" : vo.effect}">${inner}</div>`
    }

    /* ── What floats over the thread ── */
    const rail = (s) => {
      const ticks = EARLIER.map((e, i) => ({ n: i + 1, user: e.user, reply: e.reply, far: i < 3 }))
        .concat(s.turns.map((t, i) => ({ n: EARLIER.length + i + 1, user: t.user, reply: t.answer && t.answer.text ? t.answer.text : "", far: false })))
      const pin = h.ui("ch-pin", "")
      const sel = /^t\d+$/.test(pin) ? +pin.slice(1) : 0
      const card = sel ? ticks[sel - 1] : null
      const active = card ? sel : ticks.length
      return `<nav class="ch-rail" aria-label="Turns">
        <div class="ch-ticks">${ticks.map((tk) => `<button type="button" class="ch-tick" data-on="${tk.n === active ? "active" : ""}" data-ui="ch-pin=t${tk.n}" aria-label="Jump to message ${tk.n}" style="--w:${4 + Math.min(8, Math.round(tk.user.length / 9))}px"><i></i></button>`).join("")}</div>
        ${card ? `<div class="ch-rcard" style="${h.vt("ch-rcard")}">
          <div class="ch-rtop"><span>Turn ${card.n} of ${ticks.length}</span>${card.far ? "<em>loads on jump</em>" : ""}<button type="button" class="ch-ib" data-ui="ch-pin=" aria-label="Close preview">${I.x}</button></div>
          <p class="ch-q" dir="auto">${card.user.trim() ? esc(card.user) : "<i>no text</i>"}</p>
          ${card.reply ? `<p class="ch-a" dir="auto">${esc(card.reply.replace(/`/g, ""))}</p>` : ""}
        </div>` : ""}
      </nav>`
    }
    const asideWin = () => {
      if (h.ui("ch-aside", "") !== "open") return ""
      const sent = h.ui("ch-asent", "") === "1"
      return `<section class="ch-aside" role="dialog" aria-label="Aside: ${sent ? ASIDE_TITLE : "Aside"}" style="${h.vt("ch-aside", "morph lift")}">
        <header><span class="ch-grab" title="Drag to move">${X.aside}</span><b>${sent ? ASIDE_TITLE : "Aside"}</b>
          <button type="button" class="ch-ib" data-ui="ch-aside=tab" title="Open as tab" aria-label="Open as tab">${I.open}</button>
          <button type="button" class="ch-ib" data-ui="ch-aside=closed" title="Close (Esc)" aria-label="Close">${I.x}</button></header>
        <div class="ch-aside-b">${sent
          ? `<div class="ch-abub"><q>${PASSAGE}</q><span>Why on read and not on append?</span></div>
             <p class="ch-aans">Because a cursor can resume inside a live run. Merging at append would leave that cursor naming rows that no longer exist; merging when read keeps every row a cursor might name.</p>`
          : `<p class="ch-aempty">A thread of its own on the same agent and profile, linked to this one. The passage is quoted in its composer.</p>`}</div>
        <div class="ch-acomp">${sent ? "" : `<blockquote>${PASSAGE}</blockquote>`}<div class="ch-aline"><span class="ch-hold">Reply…</span><button type="button" class="ch-asend"${sent ? "" : ' data-ui="ch-asent=1"'} aria-label="Send">${I.up}</button></div></div>
        <span class="ch-resize" aria-hidden="true" title="Drag to resize"></span>
      </section>`
    }
    const switchRow = (id, vo) => `<button type="button" class="ch-sw" role="switch" aria-checked="${vo[id]}" data-ui="${flip(id)}"><span>${esc(BOOL[id][1])}</span><i></i></button>`
    const cycleRow = (id, vo) => {
      const list = id === "tv" ? VARIANTS[vo.tl] : CYCLE[id][2]
      const now = vo[id]
      const next = list[(list.indexOf(now) + 1) % list.length]
      const title = id === "tv" ? "Variant" : CYCLE[id][0]
      return list.length < 2
        ? `<div class="ch-cy"><span>${title}</span><b>${now}</b></div>`
        : `<button type="button" class="ch-cy" data-ui="ch-c-${id}=${next}"><span>${title}</span><b>${now}</b></button>`
    }
    const keysFold = () => `<dl class="ch-keys">${KEYS.map(([k, what]) => `<div><dt><kbd>${k}</kbd></dt><dd>${esc(what)}</dd></div>`).join("")}</dl>
      <p class="ch-vo-note">Only the thread in front answers, never under a dialog, and the digits never while typing. The chords are rebindable in Settings, Shortcuts.</p>
      <button type="button" class="ch-cy" data-ui="ch-pull=1"><span>Two-finger pull: refresh this thread</span><b>Try</b></button>`
    const sectionRows = (sec, vo) => {
      if (sec === "keys") return keysFold()
      const bools = Object.keys(BOOL).filter((k) => BOOL[k][2] === sec).map((k) => switchRow(k, vo))
      const cycles = Object.keys(CYCLE).filter((k) => CYCLE[k][1] === sec).map((k) => cycleRow(k, vo))
      if (sec === "tools") cycles.splice(1, 0, cycleRow("tv", vo))
      const note = sec === "tools" || sec === "think" ? '<p class="ch-vo-note">How these rows are laid out is drawn by kit-rows; the switches ride the transcript wrapper.</p>' : ""
      return `<div class="ch-vo-rows">${bools.join("")}${cycles.join("")}</div>${note}`
    }
    const menu = (vo) => {
      const sec = h.ui("ch-vo-sec", "column")
      return `<div class="ch-vo" role="dialog" aria-label="View options" style="${h.vt("ch-vo", "morph lift")}">
        <div class="ch-vo-h"><b>View options</b><span>How this device draws a thread</span><button type="button" class="ch-ib" data-ui="ch-vo-open=" aria-label="Close">${I.x}</button></div>
        <div class="ch-vo-list">${SECTIONS.map(([id, label]) => `
          <div class="ch-vo-sec" data-open="${id === sec}">
            <button type="button" class="ch-vo-st" data-ui="ch-vo-sec=${id === sec ? "none" : id}" aria-expanded="${id === sec}">${id === "keys" ? X.keys : I.chev}<span>${label}</span></button>
            ${id === sec ? sectionRows(id, vo) : ""}
          </div>`).join("")}</div>
      </div>`
    }
    const over = (s) => {
      const vo = opts()
      const out = []
      const menuOpen = h.ui("ch-vo-open", "") === "1"
      const sel = h.ui("ch-sel", "")
      const aside = h.ui("ch-aside", "")
      const inThread = !s.draft && !s.opening
      out.push(`<div class="ch-tools">${inThread ? `<button type="button" class="ch-tool" data-ui="ch-sel=${sel === "1" ? "" : "1"}" aria-pressed="${sel === "1"}" title="Select a passage (the selection toolbar rides it)" aria-label="Select a passage">${X.cursor}</button>` : ""}${menuOpen ? "" : `<button type="button" class="ch-tool" data-ui="ch-vo-open=1" title="View options" aria-label="View options" style="${h.vt("ch-vo", "morph")}">${X.sliders}</button>`}</div>`)
      if (menuOpen) out.push(menu(vo))
      if (inThread && vo.rail) out.push(rail(s))
      if (inThread && sel === "1" && !aside && !injected) out.push(`<div class="ch-qs-float"><q>${PASSAGE}</q>${selBar()}</div>`)
      out.push(asideWin())
      const toasts = []
      if (inThread && sel === "asked") toasts.push(`<button type="button" class="ch-toast" data-ui="ch-sel=">${X.quote}<span>Quoted into the composer. Nothing is sent until you send it.</span></button>`)
      if (aside === "tab") toasts.push(`<button type="button" class="ch-toast" data-ui="ch-aside=closed">${I.open}<span>Aside opened as a tab</span></button>`)
      if (h.ui("ch-pull", "") === "1") toasts.push(`<button type="button" class="ch-toast" data-ui="ch-pull=" aria-label="Refreshing this thread">${spin}<span>Refreshing this thread</span></button>`)
      if (toasts.length) out.push(`<div class="ch-toasts">${toasts.join("")}</div>`)
      if ((s.turnActive || s.paused) && vo.scope !== "composer" && SCREEN_FX.includes(vo.fx))
        out.push(`<div class="ch-run" data-fx="${vo.fx}"${vo.calm || s.paused ? " data-still" : ""} aria-hidden="true"></div>`)
      return out.join("")
    }

    /* ── The inspector ── */
    const card = (icon, title, inner, hint) =>
      `<section class="ch-card"><header>${icon}<b>${title}</b>${hint ? `<span>${hint}</span>` : ""}</header><div class="ch-card-b">${inner}</div></section>`
    const metric = (label, value) => `<div class="ch-metric"><span>${label}</span><b>${esc(value)}</b></div>`
    const tile = (label, value, sub) => `<div class="ch-tile"><span>${label}</span><b>${esc(value)}</b>${sub ? `<em>${esc(sub)}</em>` : ""}</div>`
    const empty = (text) => `<p class="ch-empty">${esc(text)}</p>`

    /* Source control: one ui key, so every verb is one click that says the whole next state. */
    const LISTS = ["s", "p", "g", "l"]
    const scmGet = () => {
      const st = { s: [], p: [], g: [], l: [] }
      h.ui("ch-scm", "").split(";").forEach((kv) => {
        const at = kv.indexOf(":")
        if (at < 1) return
        const k = kv.slice(0, at)
        const v = kv.slice(at + 1)
        st[k] = LISTS.includes(k) ? (v ? v.split(".") : []) : v
      })
      return st
    }
    const scmSet = (st, patch) => {
      const n = Object.assign({}, st, patch)
      return "ch-scm=" + Object.keys(n)
        .filter((k) => (Array.isArray(n[k]) ? n[k].length : n[k] !== undefined && n[k] !== ""))
        .map((k) => `${k}:${Array.isArray(n[k]) ? n[k].join(".") : n[k]}`).join(";")
    }
    const union = (a, b) => a.concat(b.filter((x) => !a.includes(x)))
    const minus = (a, b) => a.filter((x) => !b.includes(x))
    const NOTICE = { commit: "Commit created.", pull: "Pull complete.", push: "Push complete.", fetch: "Fetched.", stash: "Working tree stashed." }
    const HISTORY = [
      { msg: "Coalesce an open turn's chunks when they are read", who: "Mohamed", when: "2h ago", hash: "8c41f0a", refs: ["origin/compaction"], files: [0, 1] },
      { msg: "Journal: state the replay start on attached", who: "Mohamed", when: "yesterday", hash: "3be92d1", refs: [], files: [1] },
      { msg: "Merge branch main into compaction", who: "Mohamed", when: "yesterday", hash: "c90d114", refs: [], merge: true, files: [3] },
      { msg: "Seq gets gaps and is never renumbered", who: "Sara", when: "3 days ago", hash: "f02c7e5", refs: ["main", "origin/main"], files: [1, 3] },
      { msg: "Add the session journal tests", who: "Sara", when: "4 days ago", hash: "a7d33b9", refs: [], files: [2] },
      { msg: "A replay holds holdRead for its length", who: "Mohamed", when: "last week", hash: "5e10c42", refs: ["v0.42.0"], files: [1] },
    ]
    const STATUS_LETTER = ["M", "M", "U", "M"]
    const confirm = (title, text, yes, yesUi, noUi) =>
      `<div class="ch-confirm" role="alertdialog"><b>${esc(title)}</b><p>${esc(text)}</p><div><button type="button" class="ax-btn solid" data-ui="${yesUi}">${esc(yes)}</button><button type="button" class="ax-btn quiet" data-ui="${noUi}">Cancel</button></div></div>`
    const fileRow = (st, i, group) => {
      const f = D.CHANGES[i]
      const id = String(i)
      const picked = st.p.includes(id)
      const parts = f.file.split("/")
      const name = parts.pop()
      const staged = group === "staged"
      return `<div class="ch-frow" data-picked="${picked}">
        <button type="button" class="ch-check" role="checkbox" aria-checked="${picked}" aria-label="Select ${esc(name)}" data-ui="${scmSet(st, { p: picked ? minus(st.p, [id]) : union(st.p, [id]) })}">${picked ? I.check : ""}</button>
        <button type="button" class="ch-fname" data-ui="${scmSet(st, { v: "diff", f: id })}" title="${esc(f.file)}"><b>${esc(name)}</b><span>${esc(parts.join("/"))}</span></button>
        <span class="ch-lc"><em class="ch-add">+${f.add}</em><em class="ch-del">-${f.del}</em></span>
        <span class="ch-letter" data-l="${STATUS_LETTER[i]}">${STATUS_LETTER[i]}</span>
        ${!staged && STATUS_LETTER[i] !== "U" ? `<button type="button" class="ch-ib ch-danger" title="Discard Changes" aria-label="Discard Changes" data-ui="${scmSet(st, { d: id })}">${X.undo}</button>` : ""}
        <button type="button" class="ch-ib" title="${staged ? "Unstage Changes" : "Stage Changes"}" aria-label="${staged ? "Unstage Changes" : "Stage Changes"}" data-ui="${scmSet(st, { s: staged ? minus(st.s, [id]) : union(st.s, [id]) })}">${staged ? X.minus : I.plus}</button>
      </div>${st.d === id ? confirm(`Discard ${name}?`, "The working-tree changes are thrown away. Untracked files are left alone. This cannot be undone.", "Discard", scmSet(st, { g: union(st.g, [id]), s: minus(st.s, [id]), p: minus(st.p, [id]), d: "" }), scmSet(st, { d: "" })) : ""}`
    }
    const lineCounts = (ids) => {
      const add = ids.reduce((n, i) => n + D.CHANGES[+i].add, 0)
      const del = ids.reduce((n, i) => n + D.CHANGES[+i].del, 0)
      return `<span class="ch-lc"><em class="ch-add">+${add}</em><em class="ch-del">-${del}</em></span>`
    }
    const diffLines = () => `<pre class="ch-diff">${D.DIFF.map((l) => `<span class="${l.c ? "ch-" + l.c : "ch-ctxl"}">${esc(l.t)}</span>`).join("")}</pre>`
    const scm = (s) => {
      const st = scmGet()
      const variantRow = `<div class="ch-proto" title="Prototype only: not part of the app">${[["", "Project"], ["noproj", "No project"], ["norepo", "No repository"], ["loading", "Loading"]].map(([id, label]) => `<button type="button" data-ui="${scmSet(st, { y: id })}" aria-pressed="${(st.y || "") === id}">${label}</button>`).join("")}</div>`
      if (st.y === "noproj") return `${empty("This thread has no project, so there is no worktree to measure.")}${variantRow}`
      if (st.y === "loading") return `<div class="ch-pad">${h.skel("rows")}</div>${variantRow}`
      if (st.y === "norepo") return `${empty("No repository found. This project does not contain a Git repository.")}${variantRow}`
      const vis = s.changes.map((c) => String(D.CHANGES.indexOf(c))).filter((i) => !st.g.includes(i))
      const staged = vis.filter((i) => st.s.includes(i))
      const unstaged = vis.filter((i) => !st.s.includes(i))
      const repo = st.r === "1" ? "t03/daedalus-harness" : "daedalus-harness"
      const branch = st.b || (st.r === "1" ? "journal-cursor" : "compaction")
      const unpub = branch === "compaction-2" && st.q === "1"
      const ahead = +(st.o || 0)
      const behind = st.w === "1" ? 0 : 1
      const upstream = `origin/${branch}`
      const standing = unpub ? "Not published"
        : !ahead && !behind ? `Up to date with ${upstream}`
        : `${[ahead && `${ahead} to push`, behind && `${behind} to pull`].filter(Boolean).join(" · ")} · ${upstream}`
      const menuOpen = st.u || ""
      const menuBtn = (id) => scmSet(st, { u: menuOpen === id ? "" : id })
      const head = `<div class="ch-scm-h">
        <button type="button" class="ch-repo" data-ui="${menuBtn("repo")}" aria-label="Repository" title="${st.r === "1" ? "worktrees/t03/daedalus-harness" : "the project directory"} on ${esc(branch)}"><span>${repo}</span>${st.r === "1" ? '<em class="ch-badge" title="A linked git worktree - it shares its repository with another checkout">worktree</em>' : ""}${I.chev}</button>
        <button type="button" class="ch-branch" data-ui="${menuBtn("branch")}" title="Switch or create a branch">${I.branch}<span>${esc(branch)}</span></button>
        <span class="ch-stand">${esc(standing)}</span>
        <span class="ch-scm-acts">
          <button type="button" class="ch-ib" title="Fetch all remotes (updates ahead/behind)" aria-label="Fetch" data-ui="${scmSet(st, { a: "fetch", n: "" })}">${X.cloud}</button>
          <button type="button" class="ch-gbtn" title="Pull from ${upstream} (fast-forward only)"${unpub || !behind ? " disabled" : ` data-ui="${scmSet(st, { w: "1", a: "pull", n: "" })}"`}>${X.pull}<span>Pull${behind ? ` ${behind}` : ""}</span></button>
          <button type="button" class="ch-gbtn" title="${unpub ? "Publish this branch to origin" : `Push to ${upstream}`}"${unpub ? ` data-ui="${scmSet(st, { q: "", a: "push", n: "" })}"` : ahead ? ` data-ui="${scmSet(st, { o: "", a: "push", n: "" })}"` : " disabled"}>${X.push}<span>${unpub ? "Publish" : `Push${ahead ? ` ${ahead}` : ""}`}</span></button>
          <button type="button" class="ch-ib" title="Refresh repository status" aria-label="Refresh repository status" data-ui="${scmSet(st, { a: "", n: "" })}">${X.refresh}</button>
          <button type="button" class="ch-ib" aria-label="More for ${repo}" title="More" data-ui="${menuBtn("more")}">${X.more}</button>
        </span>
      </div>`
      const menus = menuOpen === "repo"
        ? `<div class="ch-menu">${[["", "daedalus-harness", ".", "compaction"], ["1", "daedalus-harness", "worktrees/t03/daedalus-harness", "journal-cursor"]].map(([r, name, path, br]) => `<button type="button" data-ui="${scmSet(st, { r, u: "", b: "" })}"><b>${name}${r ? ' <em class="ch-badge">worktree</em>' : ""}</b><span>${path} · ${br}</span>${(st.r || "") === r ? I.check : ""}</button>`).join("")}</div>`
        : menuOpen === "branch"
          ? `<div class="ch-menu">${["compaction", "journal-cursor", "main"].concat(st.C === "1" ? ["compaction-2"] : []).map((b) => `<button type="button" data-ui="${scmSet(st, { b, u: "" })}"><b>${I.branch}${b}</b>${b === branch ? I.check : ""}</button>`).join("")}
              ${st.C === "1" ? "" : `<button type="button" data-ui="${scmSet(st, { b: "compaction-2", C: "1", q: "1", u: "" })}"><b>${I.plus}Create branch compaction-2</b><span>from ${esc(branch)}</span></button>`}
              <button type="button" data-ui="${scmSet(st, { b: "windowed-replay", w: "1", u: "" })}"><b>${X.cloud}Track origin/windowed-replay</b></button></div>`
          : menuOpen === "more"
            ? `<div class="ch-menu">
                <button type="button" data-ui="${scmSet(st, { a: "fetch", n: "", u: "" })}"><b>${X.cloud}Fetch all remotes</b></button>
                <button type="button"${staged.length ? ` data-ui="${scmSet(st, { s: [], u: "" })}"` : " disabled"}><b>${X.minus}Unstage everything</b></button>
                <button type="button"${vis.length ? ` data-ui="${scmSet(st, { g: union(st.g, vis), s: [], p: [], z: "1", a: "stash", n: "", u: "" })}"` : " disabled"}><b>${X.archive}Stash everything</b></button>
                <hr><button type="button"${ahead || st.l.length ? ` data-ui="${scmSet(st, { c: "undo", u: "" })}"` : " disabled"}><b>${X.undo}Undo last commit</b></button></div>`
            : ""
      const notice = st.a && NOTICE[st.a] && st.n !== "1"
        ? `<div class="ch-notice" role="status">${I.check}<span>${NOTICE[st.a]}</span><button type="button" class="ch-ib" aria-label="Dismiss message" title="Dismiss message" data-ui="${scmSet(st, { n: "1" })}">${I.x}</button></div>` : ""
      const undoBox = st.c === "undo"
        ? confirm("Undo the last commit?", "The commit is taken back, its changes stay staged, and its message goes back in the box.", "Undo commit",
            scmSet(st, { s: union(st.s, st.l), g: minus(st.g, st.l), l: [], o: ahead > 1 ? String(ahead - 1) : "", e: "1", c: "", a: "" }), scmSet(st, { c: "" }))
        : ""
      const view = st.v || "changes"
      const panes = `<div class="ch-seg" role="tablist">${[["changes", "Changes"], ["history", "History"], ["branches", "Branches"]].map(([id, label]) => `<button type="button" role="tab" aria-selected="${view === id || (id === "changes" && view === "diff")}" data-ui="${scmSet(st, { v: id === "changes" ? "" : id })}">${label}${id === "changes" && vis.length ? `<em>${vis.length}</em>` : ""}</button>`).join("")}</div>`
      let pane
      if (view === "diff" && st.f && vis.includes(st.f)) {
        const f = D.CHANGES[+st.f]
        pane = `<div class="ch-diffh"><button type="button" class="ax-btn quiet" data-ui="${scmSet(st, { v: "", f: "" })}">${I.prev}Back</button><span>${esc(f.file)}</span></div>
          <div class="ch-hunk"><div class="ch-hh"><code>@@ -140,3 +140,7 @@</code><button type="button" class="ax-btn" data-ui="${scmSet(st, { s: union(st.s, [st.f]) })}">${st.s.includes(st.f) ? "Staged" : "Stage hunk"}</button><button type="button" class="ax-btn quiet" data-ui="${scmSet(st, { d: "h" })}">Discard hunk</button></div>${diffLines()}</div>
          ${st.d === "h" ? confirm("Discard this change?", "It is thrown away from the working tree. This cannot be undone.", "Discard", scmSet(st, { g: union(st.g, [st.f]), s: minus(st.s, [st.f]), d: "", v: "", f: "" }), scmSet(st, { d: "" })) : ""}
          <p class="ch-hint">In the app the whole diff opens in the Preview panel.</p>`
      } else if (view === "history") pane = history(st, vis, ahead)
      else if (view === "branches") pane = locations(st, vis, branch)
      else pane = changes(s, st, vis, staged, unstaged, repo, branch, ahead)
      return `<div class="ch-scm">${head}${menus}${notice}${undoBox}${panes}${pane}${variantRow}</div>`
    }
    const changes = (s, st, vis, staged, unstaged, repo, branch, ahead) => {
      const groups = []
      if (st.x === "1")
        groups.push(`<section class="ch-grp"><div class="ch-gh"><span>Merge Changes</span><em>(1)</em><span class="ch-sp"></span><button type="button" class="ch-tv" data-ui="${scmSet(st, { x: "2" })}">Mark Resolved</button></div>
          <div class="ch-frow"><span class="ch-check" aria-hidden="true"></span><span class="ch-fname"><b>CHANGELOG.md</b><span>both modified</span></span><span class="ch-letter" data-l="!">!</span></div></section>`)
      const groupHead = (title, ids, verbs) => {
        const all = ids.every((i) => st.p.includes(i))
        return `<div class="ch-gh"><button type="button" class="ch-check" role="checkbox" aria-checked="${all}" aria-label="Select all in ${title}" data-ui="${scmSet(st, { p: all ? minus(st.p, ids) : union(st.p, ids) })}">${all ? I.check : ""}</button><span>${title}</span><em>(${ids.length})</em>${lineCounts(ids)}<span class="ch-sp"></span>${verbs}</div>`
      }
      if (staged.length)
        groups.push(`<section class="ch-grp">${groupHead("Staged Changes", staged, `<button type="button" class="ch-tv" data-ui="${scmSet(st, { s: minus(st.s, staged) })}">Unstage All</button>`)}${staged.map((i) => fileRow(st, +i, "staged")).join("")}</section>`)
      const tracked = unstaged.filter((i) => STATUS_LETTER[+i] !== "U")
      if (unstaged.length)
        groups.push(`<section class="ch-grp">${groupHead("Changes", unstaged, `${tracked.length ? `<button type="button" class="ch-tv ch-danger" data-ui="${scmSet(st, { d: "all" })}">Discard All</button>` : ""}<button type="button" class="ch-tv" data-ui="${scmSet(st, { s: union(st.s, unstaged) })}">Stage All</button>`)}
          ${st.d === "all" ? confirm(`Discard all ${tracked.length} files?`, "The working-tree changes are thrown away. Untracked files are left alone. This cannot be undone.", "Discard", scmSet(st, { g: union(st.g, tracked), p: minus(st.p, tracked), d: "" }), scmSet(st, { d: "" })) : ""}
          ${unstaged.map((i) => fileRow(st, +i, "changes")).join("")}</section>`)
      const list = groups.length ? groups.join("")
        : s.editing ? `<div class="ch-pad">${h.skel("rows", 3)}</div>`
        : empty("Working tree is clean. Changes will appear here as the project moves.")
      const picked = st.p.filter((i) => vis.includes(i))
      const pickedTracked = picked.filter((i) => !st.s.includes(i) && STATUS_LETTER[+i] !== "U")
      const bulk = picked.length
        ? `<div class="ch-bulk" role="toolbar" aria-label="Bulk actions"><b>${picked.length} selected</b>
            ${picked.some((i) => !st.s.includes(i)) ? `<button type="button" class="ch-tv" data-ui="${scmSet(st, { s: union(st.s, picked), p: [] })}">Stage</button>` : ""}
            ${picked.some((i) => st.s.includes(i)) ? `<button type="button" class="ch-tv" data-ui="${scmSet(st, { s: minus(st.s, picked), p: [] })}">Unstage</button>` : ""}
            ${pickedTracked.length ? `<button type="button" class="ch-tv ch-danger" data-ui="${scmSet(st, { g: union(st.g, pickedTracked), p: [] })}">Discard</button>` : ""}
            <button type="button" class="ch-ib" title="Clear selection" aria-label="Clear selection" data-ui="${scmSet(st, { p: [] })}">${I.x}</button></div>`
        : ""
      return `<div class="ch-groups">${list}</div>${bulk}${commitBox(st, vis, staged, unstaged, repo, branch, ahead)}`
    }
    const commitBox = (st, vis, staged, unstaged, repo, branch, ahead) => {
      const amend = st.m === "1"
      const msg = st.e === "1" || st.t === "1" ? "Compact closed turns at the run's last seq" : ""
      const files = (n) => `${n} ${n === 1 ? "file" : "files"}`
      const done = (moved, plus) => scmSet(st, { g: union(st.g, moved), s: [], p: [], l: moved, o: String(ahead + plus), a: "commit", n: "", m: "", e: "", t: "", c: "" })
      let label
      let ui = ""
      if (amend) {
        label = staged.length ? `Amend with ${files(staged.length)}` : "Amend message"
        ui = scmSet(st, { g: union(st.g, staged), s: [], l: staged.length ? staged : st.l, a: "commit", n: "", m: "", e: "", t: "" })
      } else if (staged.length) {
        label = `Commit ${files(staged.length)} to ${branch}`
        ui = done(staged, 1)
      } else if (unstaged.length) {
        label = `Stage all & commit ${unstaged.length} to ${branch}`
        ui = scmSet(st, { c: "stageall" })
      } else label = `Commit to ${branch}`
      const plan = st.c === "plan" && vis.length
        ? `<div class="ch-plan"><b>${X.split}Split into 2 commits</b>
            <ol><li><span>Add compactTurn to the journal</span><em>${files(vis.filter((i) => i !== "2").length)}</em></li><li><span>Test a resume inside a compacted run</span><em>${files(vis.includes("2") ? 1 : 0)}</em></li></ol>
            <div><button type="button" class="ax-btn solid" data-ui="${done(vis, 2)}">Commit 2</button><button type="button" class="ax-btn quiet" data-ui="${scmSet(st, { c: "" })}">Cancel</button></div></div>`
        : st.c === "plan" ? `<p class="ch-hint">Nothing to split: the working tree is clean.</p>` : ""
      return `<div class="ch-cbox">
        <div class="ch-cin">${msg ? `<span class="ch-txt">${msg}</span>` : `<span class="ch-hold">${amend ? "Amended summary" : `Commit to ${repo}`}</span>`}
          <span class="ch-len" title="Summary length - 72 or fewer reads well in a log">${msg.length || ""}</span>
          <button type="button" class="ch-ib" aria-pressed="${amend}" title="${amend ? "Stop amending" : "Amend the last commit"}" aria-label="${amend ? "Stop amending" : "Amend the last commit"}" data-ui="${scmSet(st, { m: amend ? "" : "1" })}">${X.undo}</button>
          <button type="button" class="ch-ib" title="Draft the message with Default" aria-label="Draft the message with Default" data-ui="${scmSet(st, { t: "1" })}">${I.spark}</button>
          <button type="button" class="ch-ib" title="Split into logical commits with Default" aria-label="Split into logical commits with Default" data-ui="${scmSet(st, { c: "plan" })}">${X.split}</button></div>
        <div class="ch-cdesc">Description</div>
        ${plan}
        ${st.c === "stageall" ? confirm("Stage all and commit", "Nothing is staged yet, so everything changed goes into this commit.", "Stage all and commit", done(unstaged, 1), scmSet(st, { c: "" })) : ""}
        <button type="button" class="ch-commit"${ui ? ` data-ui="${ui}"` : " disabled"}>${I.check}<span>${esc(label)}</span></button>
      </div>`
    }
    const history = (st, vis, ahead) => {
      const local = Array.from({ length: ahead }, (_, i) => ({ msg: i ? "Test a resume inside a compacted run" : "Compact closed turns at the run's last seq", who: "You", when: "now", hash: ["d1e2f3a", "b4c5d6e"][i % 2], refs: i ? [] : ["compaction"], files: [0, 2] }))
      const rows = local.concat(HISTORY)
      const chosen = st.k !== undefined && st.k !== "" ? rows[+st.k] || null : null
      const more = st.P === "2"
      const table = `<div class="ch-ctable" role="table">
        <div class="ch-crow ch-thead" role="row"><span></span><span>Message</span><span>Author</span><span>Date</span><span>Commit</span></div>
        ${vis.length ? `<button type="button" class="ch-crow ch-wd" role="row" data-ui="${scmSet(st, { v: "" })}"><i class="ch-dot ch-hollow"></i><span class="ch-msg">Working Directory</span><span></span><span></span><span>${vis.length} changes</span></button>` : ""}
        ${rows.map((c, i) => `<button type="button" class="ch-crow" role="row" aria-selected="${chosen === c}" data-ui="${scmSet(st, { k: String(i), j: "" })}"><i class="ch-dot${c.merge ? " ch-merge" : ""}"></i><span class="ch-msg">${esc(c.msg)}${c.refs.map((r) => `<em class="ch-badge">${r}</em>`).join("")}</span><span>${c.who}</span><span>${c.when}</span><code>${c.hash}</code></button>`).join("")}
        <div class="ch-more"><span>Showing ${more ? 100 : 50} commits</span><button type="button" class="ch-tv" data-ui="${scmSet(st, { P: more ? "" : "2" })}">${more ? "Show fewer" : "Load more"}</button></div>
      </div>`
      const detail = chosen
        ? `<div class="ch-cdetail"><b>${esc(chosen.msg)}</b><span><code>${chosen.hash}</code> · ${chosen.who} · ${chosen.when}</span>
            ${chosen.files.map((fi) => `<button type="button" class="ch-fname" data-ui="${scmSet(st, { j: String(fi) })}" aria-pressed="${st.j === String(fi)}"><b>${esc(D.CHANGES[fi].file.split("/").pop())}</b><span>${esc(D.CHANGES[fi].file)}</span></button>`).join("")}
            ${st.j ? diffLines() : `<p class="ch-hint">Pick a file to see its changes.</p>`}</div>`
        : ""
      return table + detail
    }
    const locations = (st, vis, branch) => {
      const local = ["compaction", "journal-cursor", "main"].concat(st.C === "1" ? ["compaction-2"] : [])
      const row = (name, verb, ui, current) =>
        `<div class="ch-loc">${I.branch}<span>${esc(name)}</span>${current ? `<em class="ch-badge">current</em>` : `<button type="button" class="ch-tv" data-ui="${ui}">${verb}</button>`}</div>`
      const stashes = (st.z === "1" ? ["stash@{0}: On compaction: working tree"] : []).concat([`stash@{${st.z === "1" ? 1 : 0}}: On main: try the windowed replay`])
      return `<div class="ch-locs">
        <div class="ch-filter">${I.search}<span>Filter branches and tags</span></div>
        <div class="ch-lsec"><span class="ax-lab">Pinned</span>${row("main", "Check out", scmSet(st, { b: "main" }), branch === "main")}</div>
        <div class="ch-lsec"><span class="ax-lab">Local branches</span>${local.map((b) => row(b, "Check out", scmSet(st, { b }), b === branch)).join("")}</div>
        <div class="ch-lsec"><span class="ax-lab">Remote branches</span>${["origin/main", "origin/compaction", "origin/windowed-replay"].map((b) => row(b, "Check out as tracking branch", scmSet(st, { b: b.slice(7), w: "1" }), false)).join("")}</div>
        <div class="ch-lsec"><span class="ax-lab">Tags</span>${["v0.42.0", "v0.41.2"].map((t) => `<div class="ch-loc">${I.check}<span>${t}</span></div>`).join("")}</div>
        <div class="ch-lsec"><span class="ax-lab">Stashes</span>${stashes.map((x) => `<div class="ch-loc">${X.archive}<span>${esc(x)}</span><button type="button" class="ch-tv" data-ui="${scmSet(st, { x: "1", v: "" })}">Apply</button></div>`).join("")}</div>
        <div class="ch-stash"><span class="ch-hold">Stash message</span><button type="button" class="ax-btn"${vis.length ? ` data-ui="${scmSet(st, { g: union(st.g, vis), s: [], p: [], z: "1", a: "stash", n: "" })}"` : " disabled"}>${X.archive}Stash the working directory</button></div>
      </div>`
    }

    /* Agents: every subagent and run as an outline. */
    const AG_VIEWS = [["browse", "Browse", X.browse], ["board", "Board", X.board], ["list", "List", X.rows], ["timeline", "Timeline", X.timeline], ["flowchart", "Flowchart", X.chart]]
    const AG_FILTER = {
      all: () => true,
      running: (x) => x.state === "running" || x.state === "retrying" || x.state === "awaiting",
      done: (x) => x.state === "done" || x.state === "completed",
      failed: (x) => x.state === "failed",
    }
    const agents = (s) => {
      if (!s.agents.length && !s.run) return empty("No subagents in this thread yet.")
      const view = AG_VIEWS.some((x) => x[0] === h.ui("ch-agv", "")) ? h.ui("ch-agv", "") : "browse"
      const filter = AG_FILTER[h.ui("ch-agf", "")] ? h.ui("ch-agf", "") : "all"
      const entries = s.agents.map((a) => ({ id: a.id, name: a.title, kind: a.kind, phases: [{ name: "", steps: [{ id: a.id, name: a.title, state: a.state, clock: a.clock, a, now: a.now }] }] }))
      if (s.run) entries.push({ id: "run", name: s.run.name, run: s.run, phases: s.run.phases.map((p) => ({ name: p.name, steps: p.steps.map((x) => ({ id: x.id, name: x.name, state: x.state, clock: x.clock, now: x.now })) })) })
      const steps = entries.flatMap((e) => e.phases.flatMap((p) => p.steps))
      const match = AG_FILTER[filter]
      const shown = entries.map((e) => Object.assign({}, e, {
        phases: filter === "all" ? e.phases : e.phases.map((p) => Object.assign({}, p, { steps: p.steps.filter(match) })).filter((p) => p.steps.length),
      })).filter((e) => e.phases.length)
      const flat = shown.flatMap((e) => e.phases.flatMap((p) => p.steps))
      const tokens = s.agents.length ? "59.9k tokens" : ""
      const jump = (x) => `<button type="button" class="ch-ib" title="Show in the transcript" aria-label="Show in the transcript" data-ui="ch-pin=j${x.id}">${X.target}</button>`
      const stepRow = (x) => `<div class="ch-arow" data-s="${x.state}">${h.mark(x.state)}<span class="ch-n">${esc(x.name)}</span>${x.a ? o.ask(x.a) : ""}${x.now ? `<span class="ch-now">${esc(x.now)}</span>` : ""}<span class="ax-clock">${x.clock}</span>${jump(x)}</div>`
      const head = (e) => `<div class="ch-ahead">${e.run ? `${h.mark(e.run.status === "completed" ? "done" : e.run.status)}<b>${esc(e.name)}</b>${h.badge(e.run.status === "completed" ? "done" : e.run.status, e.run.word)}<span class="ax-clock">${e.run.done}/${e.run.total} · ${e.run.clock}</span>` : `${X.bot}<b>${esc(e.kind)}</b>`}</div>`
      let inner
      if (!shown.length) inner = empty(`No ${filter} agents.`)
      else if (view === "list") inner = flat.map(stepRow).join("")
      else if (view === "board") {
        const cols = [["running", "Running"], ["pending", "Pending"], ["done", "Done"], ["failed", "Failed"]]
        const col = (id) => flat.filter((x) => (id === "running" ? AG_FILTER.running(x) : id === "done" ? AG_FILTER.done(x) : x.state === id))
        inner = `<div class="ch-board">${cols.map(([id, label]) => `<div class="ch-col"><span class="ax-lab">${label} ${col(id).length}</span>${col(id).map((x) => `<div class="ch-bcard" data-s="${x.state}">${h.mark(x.state)}<span>${esc(x.name)}</span>${jump(x)}</div>`).join("")}</div>`).join("")}</div>`
      } else if (view === "timeline") {
        inner = `<div class="ch-tl">${flat.map((x, i) => `<div class="ch-tlrow" data-s="${x.state}"><span class="ch-n">${esc(x.name)}</span><span class="ch-track"><i style="left:${Math.min(70, i * 9)}%;width:${x.state === "pending" ? 3 : 30}%"></i></span>${jump(x)}</div>`).join("")}</div>`
      } else if (view === "flowchart") {
        inner = shown.map((e) => `<div class="ch-flowc">${head(e)}<div class="ch-fc">${e.phases.map((p, i) => `${i ? `<span class="ch-arr">${I.next}</span>` : ""}<div class="ch-box"><span class="ax-lab">${esc(p.name || "Agent")}</span>${p.steps.map((x) => `<span class="ch-fcs" data-s="${x.state}">${h.mark(x.state)}<span>${esc(x.name)}</span></span>`).join("")}</div>`).join("")}</div></div>`).join("")
      } else inner = shown.map((e) => `<div class="ch-entry">${head(e)}${e.phases.map((p) => `${p.name ? `<span class="ax-lab ch-ph">${esc(p.name)}</span>` : ""}${p.steps.map(stepRow).join("")}`).join("")}</div>`).join("")
      return `<div class="ch-agbar">
          <div class="ch-seg ch-icons" role="tablist" aria-label="Agents layout">${AG_VIEWS.map(([id, label, icon]) => `<button type="button" role="tab" title="${label}" aria-label="${label}" aria-selected="${id === view}" data-ui="ch-agv=${id}">${icon}</button>`).join("")}</div>
          <div class="ch-filters">${Object.keys(AG_FILTER).map((k) => {
            const n = steps.filter(AG_FILTER[k]).length
            if (k !== "all" && !n && filter !== k) return ""
            return `<button type="button" aria-pressed="${filter === k}" data-ui="ch-agf=${k}" data-f="${k}">${k !== "all" ? "<i></i>" : ""}${k} ${n}</button>`
          }).join("")}${tokens ? `<span class="ch-tok">${tokens}</span>` : ""}</div>
        </div><div class="ch-agbody">${inner}</div>`
    }

    /* Details: the thread read as cards. */
    const details = (s) => {
      const failed = !s.turnActive && (s.trouble === "turn failed" || s.trouble === "not installed")
      const state = s.paused ? "Paused" : s.turnActive ? "Working" : failed ? "Last turn failed" : s.trouble === "archived" ? "Archived" : "Ready"
      const active = s.agents.filter((a) => a.state === "running").length + (s.run && !s.run.settled ? 1 : 0)
      const ctx = s.context
      const tokens = s.draft ? 0 : Math.round(6200 + s.beat * 3100)
      const done = s.turns.reduce((n, t) => n + t.work.filter((e) => e.t === "step" && e.state === "done").length, 0)
      const bad = s.turns.reduce((n, t) => n + t.work.filter((e) => e.state === "failed").length, 0)
      const run = s.run
      const nowStep = run && !run.settled ? run.live[0] || run.steps.find((x) => x.state === "awaiting") : null
      const runStatus = run ? (run.status === "failed" ? "Failed" : run.settled ? "Complete" : "Running") : ""
      const tools = [["Web search", "Web Search", "Search the web and return ranked results."], ["Knowledge search", "Knowledge", "Search this project's knowledge base."], ["Get error", "Bugsnag", "Full details on an error and its latest event."]]
      return `<div class="ch-dhead"><h3>${s.draft ? "New thread" : THREAD_TITLE}</h3><div>
          <span class="ch-state" data-st="${state === "Working" ? "work" : failed ? "bad" : "ok"}">${state === "Working" ? spin : failed ? X.xCircle : I.check}${state}</span>
          ${active ? `<span class="ch-state" data-st="work">${active} active ${active === 1 ? "agent" : "agents"}</span>` : ""}</div></div>
        <div class="ch-cards">
          <section class="ch-card"><header class="ch-who"><span class="ch-av">${X.bot}</span><div><b>Daedalus Agent</b><span>Default</span></div></header>
            <div class="ch-card-b">${metric("Model", s.config.model)}${metric("Effort", s.config.effort[0].toUpperCase() + s.config.effort.slice(1))}</div></section>
          ${card(X.folder, "Workspace", `<div class="ch-ws"><span class="ch-pj">D</span><div><b>daedalus-harness</b><code>/var/www/daedalus-harness</code><p>Generic ACP harness: server, client and agent in one repo.</p></div></div>`)}
          ${s.draft ? "" : card(X.plug, `Loaded tools <em class="ch-count">${tools.length}</em>`, `${tools.map(([n, srv, d]) => `<div class="ch-tool-row"><div><b>${n}</b><em class="ch-badge">${srv}</em></div><p>${d}</p></div>`).join("")}<p class="ch-foot-note">${X.plug}Loaded by tool searches in this thread</p>`)}
          ${card(X.gauge, "Usage &amp; performance", `<div class="ch-tiles">${tile("Total tokens", tokens ? fk(tokens) : "-")}${tile("Context window", s.draft ? "-" : `${ctx}%`, s.draft ? "Not reported" : `${ctx * 2}k / 200k`)}</div>
            ${s.draft ? "" : `<div class="ch-ctx${ctx >= 85 ? " ch-hot" : ""}" role="progressbar" aria-label="Context window used" aria-valuenow="${ctx}" aria-valuemin="0" aria-valuemax="100"><i style="width:${ctx}%"></i></div>`}
            <div class="ch-metrics">${metric("Turns / requests", `${s.draft ? 0 : s.turns.length} / ${s.calls}`)}${metric("Tools done / failed", `${done} / ${bad}`)}${metric("Output / cached input", tokens ? `${fk(Math.round(tokens * 0.08))} / ${fk(Math.round(tokens * 0.7))}` : "-")}${metric("Turn / tool time", s.draft ? "- / -" : "3m 20s / 48s")}${metric("Avg. speed / last first token", s.draft ? "- / -" : "84 tok/s / 620ms")}${metric("Cache hit rate", s.calls ? "91%" : "-")}${metric("Subagent tokens", s.agents.length ? "59.9k" : "-")}${s.composer.queue.length ? metric("Queued messages", String(s.composer.queue.length)) : ""}${failed ? metric("Turn errors", "1") : ""}${s.calls ? metric("Reported cost", `${(0.04 * s.calls).toFixed(2)} USD`) : ""}</div>
            ${tokens ? `<p class="ch-foot-note">${X.coins}Runtime-reported totals</p>` : ""}`)}
          ${card(I.flow, "Workflow runs", `${nowStep ? `<div class="ch-tile ch-now"><span>Now running</span><b>${run.name} / ${esc(nowStep.name)}</b><em>${esc(nowStep.now || "")}</em></div>` : ""}
            ${run ? `<div class="ch-wrun"><div><b>${run.name}</b><span>${run.done}/${run.total}</span></div><div class="ch-ctx${run.status === "failed" ? " ch-hot" : ""}"><i style="width:${Math.round((run.done / run.total) * 100)}%"></i></div><p>${runStatus}${run.status === "failed" ? " · 1 failed" : ""}</p>
              <ul>${run.steps.slice(-3).reverse().map((x) => `<li data-s="${x.state}"><i></i><span>${esc(x.name)}</span><em>${x.state === "done" ? "Done" : x.state[0].toUpperCase() + x.state.slice(1)}</em></li>`).join("")}</ul></div>` : empty("No workflow runs yet.")}`)}
          ${card(I.activity, "Thread history", `<div class="ch-metrics">${metric("Created", "9 Dec 2026")}${metric("Last activity", s.draft ? "9 Dec 2026, 14:02" : "9 Dec 2026, 14:05")}${metric("Connected devices", "2")}</div>
            ${failed ? `<div class="ch-errnote">${X.xCircle}<span>${esc(s.tail ? s.tail.headline : "The turn failed")}</span>${copyBtn()}</div>` : ""}`)}
        </div>`
    }

    /* Trace: the thread's model calls. */
    const ASKED = ["Read, Search", "", "Read x2, Search", "Edit", "Run", "agent x2", "Search, Read", "Read x3", "workflow", "Read", "Edit, Run", ""]
    const callsOf = (s) => {
      const out = []
      const steps = {}
      for (let i = 0; i < s.calls; i++) {
        const prompt = 8400 + i * 3700
        const cache = i === 0 ? 0 : i === 6 ? 41 : 86 + (i % 4) * 2
        const write = i === 0 ? Math.round(prompt * 0.9) : i === 6 ? Math.round(prompt * 0.5) : 900 + i * 40
        const read = Math.round((prompt * cache) / 100)
        const turn = i === 1 ? 0 : s.beat === D.NEXT_TURN && i === s.calls - 1 ? 3 : 2
        steps[turn] = (steps[turn] || 0) + 1
        out.push({
          i, prompt, out: 180 + i * 95, read, write, unc: Math.max(0, prompt - read - write), cache, turn, step: steps[turn],
          lane: i === 6 || i === 7 ? 1 : 0, ttft: 420 + (i % 3) * 110, writing: 1.2 + (i % 4) * 0.6, asked: ASKED[i] || "", gap: i === 5 ? 1.4 : 0,
        })
      }
      return out
    }
    const facts = (list) => `<div class="ch-facts">${list.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>`
    const trace = (s) => {
      const calls = callsOf(s)
      if (!calls.length) return empty("No model calls recorded in this thread yet.")
      const pr = calls.reduce((n, c) => n + c.prompt, 0)
      const ou = calls.reduce((n, c) => n + c.out, 0)
      const rd = calls.reduce((n, c) => n + c.read, 0)
      const wr = calls.reduce((n, c) => n + c.write, 0)
      const un = Math.max(0, pr - rd - wr)
      const turns = new Set(calls.map((c) => c.turn).filter(Boolean)).size
      const tv = h.ui("ch-trv", "timeline")
      const open = /^c\d+$/.test(tv) ? +tv.slice(1) : -1
      const view = open >= 0 || !["prompt", "tools"].includes(tv) ? "timeline" : tv
      const max = Math.max.apply(null, calls.map((c) => c.prompt))
      const bill = `<div class="ch-bill">
        <div class="ch-big"><b>${fk(pr + ou)}</b><span>tokens billed</span><em>${calls.length} call${calls.length === 1 ? "" : "s"}${turns ? ` · ${turns} turn${turns === 1 ? "" : "s"}` : ""} · ${Math.round((rd / pr) * 100)}% cached</em><span class="ch-door" title="Recorded by the runtime itself">via acp</span></div>
        ${facts([["Prompt", fk(pr)], ["Output", fk(ou)], ["Model time", dur(Math.round(calls.reduce((n, c) => n + c.writing + c.ttft / 1000, 0)))], ["Cost", `$${(0.0041 * calls.length).toFixed(4)}`]])}
        <div class="ch-split"><i class="ch-rd" style="flex:${rd || 1}"></i><i class="ch-wr" style="flex:${wr}"></i><i class="ch-un" style="flex:${un}"></i></div>
        <div class="ch-legend"><span><i class="ch-rd"></i>Cache read ${fk(rd)}</span><span><i class="ch-wr"></i>Cache write ${fk(wr)}</span><span><i class="ch-un"></i>Uncached ${fk(un)}</span></div>
      </div>`
      const chart = `<div class="ch-blk"><div class="ch-bh"><b>Every call</b><span>Prompt sent, by cache. Click one to open it.</span></div>
        <div class="ch-chart">${calls.map((c) => `<button type="button" class="ch-col" aria-pressed="${c.i === open}" data-ui="ch-trv=c${c.i}" title="Step ${c.step} · ${fk(c.prompt)} prompt · ${c.cache}% cached" style="--h:${Math.round((c.prompt / max) * 100)}%">${c.i === 6 ? `<em class="ch-drop" title="Cache fell from 92% on the previous call">${I.alert}</em>` : ""}<span><i class="ch-un" style="flex:${c.unc}"></i><i class="ch-wr" style="flex:${c.write}"></i><i class="ch-rd" style="flex:${c.read}"></i></span></button>`).join("")}</div></div>`
      const tabs = `<div class="ch-seg" role="tablist">${[["timeline", "Timeline", `${calls.length} calls`], ["prompt", "Prompt", "~ anchored to the bill"], ["tools", "Tools", "6"]].map(([id, label, meta]) => `<button type="button" role="tab" aria-selected="${view === id}" data-ui="ch-trv=${id}">${label}<em>${meta}</em></button>`).join("")}</div>`
      const PARTS = [["System", 38], ["Tools", 21], ["User", 6], ["Assistant", 14], ["Results", 21]]
      let inner
      if (view === "prompt") {
        inner = `<div class="ch-blk"><div class="ch-bh"><b>Where the prompt went</b><span>Summed over every call · ~ counted locally, anchored to the bill</span></div>
            <div class="ch-split ch-parts">${PARTS.map(([, v], i) => `<i data-p="${i}" style="flex:${v}"></i>`).join("")}</div>
            ${PARTS.map(([k, v], i) => `<div class="ch-leg"><i data-p="${i}"></i><span>${k}</span><b>~${fk(Math.round((pr * v) / 100))}</b><em>${v}%</em></div>`).join("")}</div>
          <div class="ch-blk"><div class="ch-bh"><b>System prompt</b><span>Newest call, biggest sections</span></div>
            ${[["AGENT.md", "12.4k"], ["Tool rules", "3.1k"], ["Persona: Refactorer", "1.2k"], ["Skills", "0.8k"]].map(([k, v]) => `<div class="ch-leg"><i></i><span>${k}</span><b>${v}</b></div>`).join("")}</div>`
      } else if (view === "tools") {
        const used = h.ui("ch-trt", "all") === "used"
        const tools = [["Read", 6, "0.4k", "1.1k", "18.2k"], ["Search", 3, "0.3k", "0.4k", "6.1k"], ["Edit", 2, "0.6k", "1.9k", "0.4k"], ["Run", 2, "0.4k", "0.2k", "2.3k"], ["agent", 2, "1.8k", "0.9k", "4.4k"], ["workflow", 1, "2.1k", "0.6k", "0.9k"], ["web_fetch", 0, "0.5k", "-", "-"], ["knowledge_add", 0, "0.4k", "-", "-"]]
        inner = `<div class="ch-blk"><div class="ch-bh"><b>Tools &amp; MCP servers</b><span>Definitions plus calls and results, in the newest call's prompt.</span></div>
            ${facts([["MCP servers", "4"], ["Definitions", "9.8k"], ["Calls + results", "31.2k"]])}
            <div class="ch-show"><span>Show</span>${["all", "used"].map((k) => `<button type="button" aria-pressed="${(used ? "used" : "all") === k}" data-ui="ch-trt=${k}">${k === "all" ? "All" : "Used"}</button>`).join("")}</div>
            <div class="ch-ttable"><div class="ch-thead"><span>Tool</span><span>Called</span><span title="What its definition costs on every call">Definition</span><span title="Its calls' arguments in the history">Calls</span><span title="Its results in the history">Results</span></div>
            ${(used ? tools.filter((t) => t[1]) : tools).map((t) => `<div><span>${t[0]}</span><span>${t[1]}</span><span>${t[2]}</span><span>${t[3]}</span><span>${t[4]}</span></div>`).join("")}</div></div>
          <div class="ch-blk"><div class="ch-bh"><b>Most called</b></div>${tools.filter((t) => t[1]).slice(0, 4).map((t) => `<div class="ch-leg"><i></i><span>${t[0]}</span><b>${t[1]}</b></div>`).join("")}</div>
          <div class="ch-blk"><div class="ch-bh"><b>By server</b></div>${[["Built-in tools", "4.2k"], ["harness", "2.6k"], ["knowledge", "1.6k"], ["Bugsnag", "1.4k"]].map(([k, v]) => `<div class="ch-leg"><i></i><span>${k}</span><b>${v}</b></div>`).join("")}</div>`
      } else {
        const groups = [3, 2, 0].filter((t) => calls.some((c) => c.turn === t))
        const detail = (c) => `<div class="ch-call">
            ${facts([["First token", `${c.ttft}ms`], ["Writing", `${c.writing.toFixed(1)}s`], ["Request", `${(c.writing + c.ttft / 1000).toFixed(1)}s`], ["Speed", `${Math.round(c.out / c.writing)} tok/s`], ["Cost", `$${(0.0041 + c.i * 0.0003).toFixed(4)}`]])}
            <span class="ax-lab">Where the prompt went</span>
            <div class="ch-split ch-parts">${PARTS.map(([, v], i) => `<i data-p="${i}" style="flex:${c.lane && i === 1 ? 0 : v}"></i>`).join("")}</div>
            ${c.lane ? `<p class="ch-hint">Tool definitions: not seen. Not visible to this door: tool definitions.</p>` : ""}
            ${c.asked ? `<span class="ax-lab">Asked to run</span><div class="ch-chips">${c.asked.split(", ").map((x) => `<code>${esc(x)}</code>`).join("")}</div>` : ""}
            <span class="ax-lab">Tool calls and results in this prompt</span><p class="ch-hint">${c.step > 1 ? `${c.step - 1} calls, ~${fk(Math.max(0, c.prompt - 7600))} tokens of results` : "None yet in this turn."}</p>
            <div class="ch-prefix">${[["System prompt", "17.5k"], ["Tool definitions", c.lane ? "Not seen" : "9.8k"], ["MCP definitions", "3.4k"]].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>
            <p class="ch-hint">${c.i ? "Prefix as last sent - it did not change on this call." : "The first call: the prefix was written to the cache."}</p>
          </div>`
        const row = (c) => `${c.gap ? `<div class="ch-gap" title="No tool, subagent or wait was recorded in this time: the provider queueing the request, the network, or the harness stalled"><span>Nothing ran</span><em>${c.gap}s</em></div>` : ""}
          <button type="button" class="ch-crow2" aria-expanded="${c.i === open}" data-ui="ch-trv=${c.i === open ? "timeline" : `c${c.i}`}">
            <span class="ch-stp">${c.step}</span><span class="ch-askc">${c.asked ? esc(c.asked) : "<i>-</i>"}</span>
            <span class="ch-wf"><i class="ch-tt" style="width:${Math.round(c.ttft / 40)}%"></i><i class="ch-wr" style="width:${Math.round(c.writing * 14)}%"></i></span>
            <span class="ch-pr">${fk(c.prompt)}</span><span class="ch-ca${c.i === 6 ? " ch-drop" : ""}">${c.cache}%</span>
          </button>${c.i === open ? detail(c) : ""}`
        inner = `<div class="ch-tline"><div class="ch-crow2 ch-thead"><span>Step</span><span>Asked for</span><span>Waterfall</span><span>Prompt</span><span>Cache</span></div>
          ${groups.map((t) => {
            const list = calls.filter((c) => c.turn === t)
            const lanes = [0, 1].filter((l) => list.some((c) => c.lane === l))
            return `<div class="ch-turn"><span class="ax-lab">${t ? `Turn ${t}` : "Outside a turn"}</span>${lanes.map((l) => `${lanes.length > 1 ? `<span class="ch-lane">${l ? "Subagent 1" : "This thread"}</span>` : ""}${list.filter((c) => c.lane === l).reverse().map(row).join("")}`).join("")}</div>`
          }).join("")}</div>`
      }
      return `<div class="ch-trace">${bill}${chart}${tabs}${inner}${s.turnActive ? `<div class="ch-pad">${h.skel("rows", 1)}</div>` : ""}</div>`
    }

    const TABS = [["changes", "Source Control"], ["agents", "Agents"], ["details", "Details"], ["trace", "Trace"]]
    o.panelBody = (s, tab) => {
      const inner = tab === "changes" ? scm(s) : tab === "agents" ? agents(s) : tab === "trace" ? trace(s) : details(s)
      return `<div class="ch-pane" data-tab="${tab}">${inner}</div>`
    }
    o.panel = (s) => {
      const tab = h.ui("panel", "")
      const st = scmGet()
      const files = s.changes.filter((c) => !st.g.includes(String(D.CHANGES.indexOf(c)))).length
      const running = s.agents.filter((a) => a.state === "running").length + (s.run && !s.run.settled ? 1 : 0)
      const total = s.agents.length + (s.run ? 1 : 0)
      const count = { changes: files ? String(files) : "", agents: total ? (running ? `${running}/${total}` : String(total)) : "", details: "", trace: "" }
      return `
        <section class="th-panel ch-insp" style="${h.vt("ind-" + tab, "morph lift")}" aria-label="Thread inspector">
          <span class="ch-grip" role="separator" aria-label="Resize the inspector" title="Drag to resize · double-click to reset"></span>
          <header><div class="pn-tabs" role="tablist">${TABS.map(([id, label]) => `<button type="button" role="tab" data-ui="panel=${id}" aria-selected="${id === tab}">${label}${count[id] ? `<em class="ch-count">${count[id]}</em>` : ""}</button>`).join("")}</div>
            <button type="button" class="pn-x" data-ui="panel=" aria-label="Hide the inspector" title="Hide the inspector">${X.hide}</button></header>
          <div class="ch-pbody">${o.panelBody(s, tab)}</div>
        </section>`
    }

    K = { flow, over }
  })

  /* ── The slots ── */
  const baseFlow = STORY.flow
  STORY.flow = (s, v, h) => (K ? K.flow(s, v, baseFlow) : baseFlow(s, v, h))
  const baseOver = STORY.over
  STORY.over = (s, v, h) => (baseOver ? baseOver(s, v, h) : "") + (K ? K.over(s) : "")
})()
