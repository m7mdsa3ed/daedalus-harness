/* ── The story every thread-redesign prototype plays ──
   One thread, fourteen beats, so each variant is judged on the same crowded
   moments rather than on a two-message happy path:

     a settled turn above · a message typed, then sent · a thought streaming ·
     a run of reads and searches · a plan, an edit and prose arriving together ·
     a permission · a command whose output streams and fails · two workers out
     (a subagent, and an ask of another pair) · a workflow run that fans out
     and retries a step · the turn ending while the run is parked on an
     approval, with a message queued · the run working on in the background ·
     it settling and reporting back · the queued message becoming the next turn.

   The words are the app's own: a turn is a user message and the blocks that
   answer it; a step is read, search, edit or execute; a run is phases of steps,
   and a step is pending, running, retrying, awaiting approval, done or failed
   (`workflow/step-status.ts`); an ask wears the pair that answered it
   (`AskAgentChip`); "background" is what a thread is when its turn is over and
   a run is not.

   Around the story, the things a thread carries whatever beat it is on: the
   composer's settings (model, effort, mode — every pick staged, then applied),
   queue against steer, the first message's classification, an attachment, the
   four panels (Changes, Agents, Details, Trace) and the states a thread can be
   in when something is wrong (opening, reconnecting, retrying, held, a failed
   turn, an agent that will not start, an archived thread).

   Not covered, on purpose: a form elicitation, images, a generated
   `openui-lang` view, a shell run, compaction, the turn rail and the aside
   window. They are surfaces of their own and none changes how a turn or a
   worker is laid out.

   Classic script, after `shared-transcript.js` and `shared-stage.js`. */
(function () {
  const I = ST.I
  const esc = TX.esc

  const BEATS = [
    "Composing", "Sent", "Thinking", "Reading", "Editing", "Needs you", "Running",
    "Handed off", "Run launched", "Fan-out, retry", "Gate, turn ended", "Verify", "Settled", "Next turn",
  ]
  /* The workers' own clock: which of their nine moments each beat shows. */
  const AB = [-1, -1, -1, -1, -1, -1, -1, 0, 2, 4, 5, 7, 8, 8]
  const TURN_ENDS = 10
  const NEXT_TURN = 13

  /* ── The words ── */
  const U_A = "Where does the journal get merged today?"
  const ANS_A =
    "In `coalescedPage` (session-journal.ts:140). An open turn's streamed chunks are merged when they are read, never at append, so a cursor resuming inside a live run is still answerable from rows nothing merged."
  const U_B =
    "Compact closed turns in the journal, and prove a resume whose cursor lands inside a compacted run still replays correctly."
  const THOUGHT =
    "Compaction rewrites a closed turn at its run's last seq, so a cursor inside the run points at rows that are gone. The resume has to notice that and replay from 0. First: where the merge lives today, and whether closing a turn can reuse it."
  const P1 =
    "The merge already exists for an open turn, in `coalescedPage`. Closing a turn can reuse it and write the result back in place, so I'll add `compactTurn` first and run the journal tests against it."
  const P2 =
    "One test fails, and it is the one that matters: the resume path. Three things can run at once from here. I'll send a subagent to audit the journal's readers, ask Codex for a second read of the cursor math, then run `ship-change` on what they find."
  const P3 =
    "The build phase is done and the run is parked on your approval before it reviews and verifies. It keeps working after this turn ends, and reports back when it settles."
  const FINAL =
    "Compaction is in. Closed turns are rewritten at each run's last seq, and a resume inside a compacted run is answered as a fresh replay from 0. Typecheck and the resume e2e both pass."
  const FAILED =
    "The run stopped in Verify. `Resume e2e` failed at seq 412: the replay started at the cursor instead of 0. Nothing was merged."
  const QUEUED = "also add a CHANGELOG line for it"
  const STEER = "Move every reader to seq, not only the resume path."
  const INSIGHT = "Seq gets gaps and is never renumbered, so every reader moves by seq and never by row count. That is the whole reason a compacted run can be rewritten in place."
  /* What the decision model made of the first message (`classify-ahead`). */
  const CLASSIFIED = { persona: "Refactorer", match: "67%", why: "asks for a behaviour-preserving change, with a proof" }
  const ATTACHED = ["journal-compaction.md"]
  const DIFF = [
    { t: "@@ session-journal.ts:140 @@" },
    { t: "-  // closed turns are left as they were appended", c: "del" },
    { t: "+  export function compactTurn(log, turn) {", c: "add" },
    { t: "+    const runs = coalescedPage(log, turn.from, turn.to)", c: "add" },
    { t: "+    for (const run of runs) log.rewrite(run, run.lastSeq)", c: "add" },
    { t: "+  }", c: "add" },
  ]
  const TERM = [
    { t: "$ pnpm test:session-journal", c: "cmd" },
    { t: "ok    appends in order", c: "ok" },
    { t: "ok    coalesces an open turn", c: "ok" },
    { t: "FAIL  resume inside a compacted run", c: "bad" },
    { t: "      expected a replay from 0, got one from seq 412" },
    { t: "2 passed, 1 failed" },
  ]

  /* ── The turns. `on` is [the beat it appears, the beat it is over]. ── */
  const A_EVENTS = [
    { id: "a1", t: "thought", k: "think", secs: "3s", text: "The merge is on the read path, not the append path. Find the reader." },
    { id: "a2", t: "step", k: "search", title: "Search", target: '"merge"', meta: "9 matches" },
    { id: "a3", t: "step", k: "read", title: "Read", target: "session-journal.ts", meta: "412 lines" },
    { id: "a4", t: "step", k: "read", title: "Read", target: "acp-bridge.ts", meta: "1,208 lines" },
    { id: "a5", t: "prose", text: ANS_A },
  ]
  const B_EVENTS = [
    { id: "b1", t: "thought", k: "think", secs: "7s", text: THOUGHT, on: [2, 3] },
    { id: "b2", t: "step", k: "read", title: "Read", target: "session-journal.ts", meta: "412 lines", on: [3, 3] },
    { id: "b3", t: "step", k: "search", title: "Search", target: '"coalescedPage"', meta: "6 matches", on: [3, 3] },
    { id: "b4", t: "step", k: "read", title: "Read", target: "journal-compaction.md", meta: "96 lines", on: [3, 4] },
    { id: "st", t: "steer", text: STEER, on: [4, 99] },
    { id: "p1", t: "prose", text: P1, on: [4, 5] },
    { id: "b5", t: "step", k: "edit", title: "Edit", target: "session-journal.ts", meta: "+4 -1", on: [4, 5] },
    { id: "b6", t: "step", k: "execute", title: "Run", target: "pnpm test:session-journal", meta: "1 failed", on: [5, 7], ask: true, fails: true },
    { id: "p2", t: "prose", text: P2, on: [7, 8] },
    { id: "wk", t: "workers", on: [7, 99] },
    { id: "run", t: "run", on: [8, 99] },
    { id: "p3", t: "prose", text: P3, on: [10, 11] },
    { id: "p4", t: "prose", on: [12, 13] },
  ]
  /* ── What the thread carries around the story ── */
  const CONFIG = { model: "fable-5", effort: "high", mode: "Auto" }
  const OPTIONS = {
    model: ["fable-5", "fable-5-fast", "opus-lite"],
    effort: ["low", "medium", "high"],
    mode: ["Ask", "Auto", "Plan"],
  }
  const CHANGES = [
    { file: "server/src/session-journal.ts", add: 4, del: 1, at: 5 },
    { file: "server/src/journal.ts", add: 38, del: 4, at: 9 },
    { file: "server/src/session-journal.test.ts", add: 61, del: 0, at: 9 },
    { file: "server/src/replay.ts", add: 3, del: 3, at: 12 },
  ]
  const CALLS = [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 10, 11]
  const TROUBLES = ["opening", "reconnecting", "retrying", "held", "turn failed", "agent failed", "archived"]
  /* A thread-level state is said once, over the composer; a turn-level one
     (retrying, held, failed) is said where the turn is. */
  const BANNERS = {
    reconnecting: { tone: "wait", icon: "wifi", title: "Connection lost", detail: "Reconnecting in 3s. The thread is as you left it; nothing respawns.", action: "Retry now" },
    "agent failed": { tone: "bad", icon: "alert", title: "Couldn't start the agent process", detail: "spawn EACCES /usr/local/bin/daedalus-agent", install: "pnpm add -g @daedalus/agent", action: "Retry" },
    archived: { tone: "quiet", icon: "power", title: "Agent stopped", detail: "Retired after 30 minutes idle. The transcript is read from its journal.", action: "Revive" },
  }
  const TODOS = [["Write compactTurn", 5], ["Run the journal tests", 7], ["Audit readers that count rows", 8], ["Guard the resume cursor", 12]]
  const B_CLOCK = ["", "0:01", "0:07", "0:19", "0:41", "0:58", "1:12", "1:31", "1:54", "2:31", "2:59"]

  /* ── The workers. `at` is one letter per moment of their own clock. ── */
  const CODE = { p: "pending", r: "running", t: "retrying", a: "awaiting", d: "done", f: "failed" }
  const AGENTS = [
    {
      id: "audit", at: "rrddddddd", shown: [2, 4], secs: [18, 64, 102],
      title: "Audit journal readers", kind: "general-purpose", tokens: "38.2k",
      brief: "Find every reader of the session journal that advances by row count instead of by seq. Report the file, the line and the fix for each.",
      acts: ['Search "coalescedPage" in server/src', "Read server/src/session-journal.ts", "Read server/src/acp-bridge.ts", 'Search "rowCount" in server/src', "Read server/src/replay.ts"],
      report: "Three readers move by row count: `replayFrom` (replay.ts:88), the replay's progress meter (thread-socket.ts:214) and `windowOf` (journal.ts:301). All three should move by seq.",
    },
    {
      id: "review", at: "rdddddddd", shown: [2], secs: [12, 47],
      title: "Review the cursor math", kind: "code-reviewer", tokens: "21.7k", ask: { agent: "Codex", profile: "Default" },
      brief: "Second read of the resume path: is `compactedFrom < cursor` the right test for a cursor that lands inside a compacted run?",
      acts: ["Read server/src/journal.ts", "Read docs/plans/journal-compaction.md", 'Search "compactedFrom" in server/src'],
      report: "The guard is right. The off-by-one is at the run's last seq: a cursor *equal* to it is already past the run and must not trigger a fresh replay.",
    },
  ]
  const GATE = { text: "Merge compaction into main?", options: ["Approve", "Request changes"] }
  const PHASES = [
    { id: "plan", name: "Plan", steps: [{ id: "outline", at: "pprdddddd", name: "Outline the change", now: "Read docs/plans/journal-compaction.md" }] },
    {
      id: "build", name: "Build", steps: [
        { id: "compact", at: "ppprddddd", name: "Rewrite at the last seq", now: "Edit server/src/journal.ts" },
        { id: "guard", at: "ppprtdddd", name: "Guard the resume cursor", now: "Run pnpm test:session-journal", retry: "Attempt 2 of 3, backing off 4s" },
        { id: "tests", at: "ppprrdddd", name: "Journal tests", now: "Write session-journal.test.ts" },
      ],
    },
    { id: "review", name: "Review", gate: GATE, steps: [{ id: "diff", at: "pppppardd", name: "Review the diff", now: "Read the diff, 6 files" }] },
    {
      id: "verify", name: "Verify", steps: [
        { id: "tsc", at: "pppppppdd", name: "Typecheck", now: "Run pnpm exec tsc --noEmit" },
        { id: "e2e", at: "ppppppprd", name: "Resume e2e", now: "Resume at seq 412, inside a compacted run" },
      ],
    },
  ]
  const TOKENS_K = [0, 0, 18, 96, 171, 244, 268, 351, 412]
  const clock = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`

  function agentsAt(b) {
    return AGENTS.map((a) => {
      const st = CODE[a.at[b]]
      const n = st === "running" ? a.shown[b] : a.acts.length
      return Object.assign({}, a, {
        state: st, acts: a.acts.slice(0, n), now: st === "running" ? a.acts[n - 1] : null,
        clock: clock(a.secs[Math.min(b, a.secs.length - 1)]),
      })
    })
  }

  function runAt(b, flags) {
    const phases = PHASES.map((p) => {
      const steps = p.steps.map((x, i) => {
        let st = CODE[x.at[b]]
        if (flags.fail && b === 8 && x.id === "e2e") st = "failed"
        const start = x.at.search(/[^p]/)
        return Object.assign({}, x, {
          state: st, phase: p.id,
          now: st === "running" ? x.now : st === "retrying" ? x.retry : st === "failed" ? "Replay started at the cursor, expected 0" : null,
          clock: st === "pending" ? "" : clock(11 + i * 6 + 37 * (Math.min(b, x.at.indexOf("d")) - start)),
          gate: st === "awaiting" ? p.gate : null,
        })
      })
      const has = (s) => steps.some((x) => x.state === s)
      const st = has("failed") ? "failed" : has("awaiting") ? "awaiting" : has("running") || has("retrying") ? "running"
        : steps.every((x) => x.state === "done") ? "done" : "pending"
      return Object.assign({}, p, { steps, state: st, done: steps.filter((x) => x.state === "done").length, gate: st === "awaiting" ? p.gate : null })
    })
    const steps = phases.flatMap((p) => p.steps)
    const live = steps.filter((x) => x.state === "running" || x.state === "retrying")
    const status = steps.some((x) => x.state === "failed") ? "failed" : b === 8 ? "completed"
      : steps.some((x) => x.state === "awaiting") ? "awaiting" : flags.pause ? "paused" : "running"
    const current = phases.find((p) => p.state !== "done") || phases[phases.length - 1]
    const started = steps.filter((x) => x.state !== "pending").length
    const secs = 23 + 52 * (b - 2)
    const headline =
      status === "awaiting" ? `Waiting on you: ${GATE.text}`
      : status === "paused" ? "Paused, its clocks stand still"
      : status === "completed" ? `${steps.length} steps in ${clock(secs)}`
      : status === "failed" ? "Resume e2e failed in Verify"
      : live.length > 1 ? `${current.name}, ${live.length} in parallel`
      : `${current.name}: ${live[0] ? live[0].name : ""}`
    return {
      name: "ship-change", status, word: ST.WORD[status], phases, steps, live, current, headline,
      gate: status === "awaiting" ? GATE : null,
      done: steps.filter((x) => x.state === "done").length, total: steps.length, clock: clock(secs),
      settled: status === "completed" || status === "failed",
      budgets: [
        { label: "Tokens", reading: `${TOKENS_K[b]}k / 600k`, ratio: TOKENS_K[b] / 600 },
        { label: "Agents", reading: `${started} / 8`, ratio: started / 8 },
        { label: "Wall time", reading: `~${clock(secs)} / 15:00`, ratio: secs / 900 },
      ],
    }
  }

  /* A turn at a beat: its events with their states, grouped into the blocks a
     variant lays out — a run of work, a passage of prose, the workers, the run. */
  function turnOf(def, b, extra) {
    const events = def.events
      .filter((e) => !e.on || b >= e.on[0])
      .map((e) => {
        if (!e.on) return Object.assign({}, e, { state: "done", fresh: false })
        const over = b >= e.on[1]
        const state = !over ? (e.ask && b === e.on[0] ? "awaiting" : "running") : e.fails ? "failed" : "done"
        /* A command starts streaming when it starts running, not when it asks. */
        return Object.assign({}, e, { state, fresh: b === (e.ask ? e.on[0] + 1 : e.on[0]) })
      })
    const blocks = []
    events.forEach((e) => {
      const work = e.t === "thought" || e.t === "step"
      const lastBlock = blocks[blocks.length - 1]
      if (work && lastBlock && lastBlock.type === "work") lastBlock.events.push(e)
      else if (work) blocks.push({ type: "work", id: e.id, events: [e] })
      else blocks.push({ type: e.t, id: e.id, ev: e })
    })
    const work = events.filter((e) => e.t === "thought" || e.t === "step")
    const prose = events.filter((e) => e.t === "prose")
    return Object.assign({ id: def.id, n: def.n, user: def.user, at: def.at, events, blocks, work, cur: work.find((e) => e.state === "running" || e.state === "awaiting") || null, answer: prose[prose.length - 1] || null, writing: prose.some((e) => e.state === "running") }, extra)
  }

  /* ── Feature kits ──
     The story owns the timeline; a kit (`kit-rows.js`, `kit-composer.js`,
     `kit-chrome.js`) owns how one area of the real thread is drawn. A kit adds
     events to a turn (`TH.extra`), adds or replaces helpers (`TH.kits`), and
     wraps or sets the story's slots (`TH.story`). Every page inherits a kit
     because it only ever reaches these through `h` and the story. */
  const EXTRA = { a: [], b: [] }
  const KITS = []
  /* `{ after: <event id>, ...event }` goes in after that event; no match, at the end. */
  const withExtra = (list, extra) => {
    const out = list.slice()
    extra.forEach((x) => {
      const at = out.findIndex((e) => e.id === x.after)
      out.splice(at < 0 ? out.length : at + 1, 0, x)
    })
    return out
  }

  function state(S) {
    const b = S.beat
    const f = S.flags
    const ab = AB[b]
    const agents = ab < 0 ? [] : agentsAt(ab)
    const run = ab >= 2 ? runAt(ab, f) : null
    const failed = !!run && run.status === "failed"
    const bLive = b >= 1 && b < TURN_ENDS
    const turnActive = bLive || b === NEXT_TURN
    const trouble = f.trouble || ""
    const tail = turnActive && (trouble === "retrying" || trouble === "held" || trouble === "turn failed") ? { kind: trouble } : null

    const turns = [turnOf({ id: "a", n: 1, user: U_A, at: "12m ago", events: withExtra(A_EVENTS, EXTRA.a) }, b, { live: false, foot: { dur: "21s", steps: 3, files: 0, tokens: "6.2k" }, clock: "0:21" })]
    if (b >= 1) {
      const events = withExtra(B_EVENTS, EXTRA.b).map((e) => (e.id === "p4" ? Object.assign({}, e, { text: failed ? FAILED : FINAL, insight: failed ? null : INSIGHT }) : e))
      const t = turnOf({ id: "b", n: 2, user: U_B, at: b < 3 ? "now" : "4m ago", events }, b, {
        live: bLive, clock: B_CLOCK[Math.min(b, TURN_ENDS)], files: ATTACHED, classified: CLASSIFIED,
        foot: b >= TURN_ENDS ? { dur: "2m 59s", steps: 6, files: 1, tokens: "41.3k" } : null,
        sugg: b === 12 ? (failed ? ["Show the failing replay", "Rerun Verify"] : ["Add a regression test", "Show the diff", "Open the run"]) : null,
        plan: b >= 4 ? TODOS.map(([text, at], i, all) => ({ text, done: b >= at, active: bLive && b < at && (i === 0 || b >= all[i - 1][1]) })) : null,
      })
      const out = agents.filter((a) => a.state === "running").length
      t.now = t.cur ? (t.cur.t === "thought" ? "Thinking" : t.cur.state === "awaiting" ? `Waiting for you: ${t.cur.title} ${t.cur.target}` : `${t.cur.title} ${t.cur.target}`)
        : t.writing ? "Writing" : run ? "Running ship-change" : out ? `Waiting on ${out} workers` : b === 1 ? "Sending" : "Thinking"
      turns.push(t)
    }
    if (b === NEXT_TURN) turns.push(turnOf({ id: "c", n: 3, user: QUEUED, at: "now", events: [] }, b, { live: true, clock: "0:01", now: "Thinking" }))
    turns.forEach((t, i) => (t.latest = i === turns.length - 1))

    const staged = f.staged && Object.keys(f.staged).length ? f.staged : null
    const changes = CHANGES.filter((c) => b >= c.at)
    return {
      beat: b, flags: f, turns, live: turns.find((t) => t.live) || null, agents, run, turnActive,
      /* The turn is over and the run is not: the thread is still not done. */
      background: !!run && !turnActive && !run.settled,
      paused: !!f.pause && !!run && !run.settled,
      /* What is wrong, if anything: with the turn (`tail`), or with the thread. */
      tail, banner: BANNERS[trouble] || null, opening: trouble === "opening",
      notice: "Effort set to high", notices: f.notices || [],
      config: Object.assign({}, CONFIG, f.config), staged,
      changes, editing: b === 4, calls: CALLS[b], context: 18 + 2 * b,
      composer: {
        /* Typed into an idle thread it is a message; typed into a running turn
           it is a choice between the queue and a steer. */
        text: b === 0 ? { id: "b", text: U_B } : b === 3 ? { id: "st", text: STEER } : null,
        files: b === 0 ? ATTACHED : [],
        suggest: b === 0 ? CLASSIFIED : null,
        queue: b >= TURN_ENDS && b < NEXT_TURN ? [{ id: "c", text: QUEUED }] : [],
        placeholder: turnActive ? "Queue a message, or steer the turn…" : "Reply…",
        stop: turnActive,
      },
    }
  }

  function helpers(h) {
    const KIND = { read: I.read, edit: I.edit, search: I.search, execute: I.exec, think: I.think }
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
    const arriving = (ev) => h.fresh() && ev.fresh
    const o = {
      /* A kit's: an icon per step kind, a body per step kind, and whether an
         event is arriving on this paint (so its text streams once). */
      icons: KIND, bodies: {}, arriving,
      /* The name a message carries from the composer into the transcript. */
      msg: (t) => h.vt("msg-" + t.id, "morph"),
      files: (list) => `<div class="th-files">${list.map((name, i) => `<span class="th-file" style="${h.vt("att-" + i, "morph")}">${I.clip}${esc(name)}</span>`).join("")}</div>`,
      classified: (c) => `<span class="th-class" title="Classified from the first message: ${esc(c.why)}">${I.spark}${esc(c.persona)} · ${esc(c.match)} match</span>`,
      bubble: (t) => `<div class="u-msg"><div class="u-bubble" style="${o.msg(t)}">${esc(t.user)}</div>${t.files ? o.files(t.files) : ""}<div class="u-meta">${t.classified ? o.classified(t.classified) : ""}<span>${esc(t.at)}</span></div></div>`,
      /* A message sent *into* the running turn, where the queue would have waited. */
      steer: (ev) => `<div class="u-msg th-steer"><div class="u-bubble" style="${h.vt("msg-" + ev.id, "morph")}">${esc(ev.text)}</div><div class="u-meta"><span>Steered into the turn</span></div></div>`,
      kind: (ev, name) => `<span class="th-kind" data-k="${ev.k}" data-s="${ev.state}"${name ? ` style="${h.vt("ev-" + ev.id, "morph")}"` : ""} title="${esc(o.label(ev))}">${KIND[ev.k] || I.other}</span>`,
      /* A run of work as its marks: one per step, each still that step. */
      chips: (events) => `<span class="th-chips">${events.map((ev) => o.kind(ev, true)).join("")}</span>`,
      label: (ev) => (ev.t === "thought" ? (ev.state === "running" ? "Thinking" : `Thought for ${ev.secs}`) : `${ev.title} ${ev.target}`),
      step: (ev) => {
        const live = ev.state === "running"
        const meta = live ? "" : ev.state === "awaiting" ? "needs you" : ev.t === "thought" ? "" : ev.meta
        return `<span class="th-step" data-k="${ev.k}" data-s="${ev.state}">${o.kind(ev)}<span class="t${live ? " shimmer" : ""}">${ev.t === "thought" ? o.label(ev) : ev.title}</span>${ev.target ? `<span class="file-chip">${esc(ev.target)}</span>` : ""}<span class="meta">${esc(meta)}</span>${live || ev.state === "awaiting" || ev.state === "failed" ? h.mark(ev.state) : ""}</span>`
      },
      /* A shape standing in for content that has not arrived. */
      skel: (kind, n) => {
        const widths = kind === "diff" ? [38, 84, 72, 56, 64] : kind === "rows" ? [70, 54, 82, 46, 66] : [92, 78, 44]
        return `<div class="sk sk-${kind}" aria-hidden="true">${widths.slice(0, n || widths.length).map((w) => `<i style="width:${w}%"></i>`).join("")}</div>`
      },
      hasBody: (ev) => ev.t === "thought" || ev.k === "edit" || ev.k === "execute" || !!o.bodies[ev.k],
      /* What a step holds: the thought, the diff, the command's output — or,
         while the agent is blocked on a person, the question. */
      body: (ev) => {
        if (ev.t === "thought") return `<p class="th-thought">${h.stream(ev.text, { on: arriving(ev), live: ev.state === "running" })}</p>`
        if (o.bodies[ev.k] && ev.state !== "awaiting") return o.bodies[ev.k](ev)
        /* An edit still being written has a shape and no lines yet. */
        if (ev.k === "edit") return ev.state === "running" ? o.skel("diff") : `<pre class="th-diff">${h.lines(DIFF, { on: false })}</pre>`
        if (ev.state === "awaiting") return o.perm(ev)
        const live = ev.state === "running"
        return `<pre class="th-term">${h.lines(live ? TERM.slice(0, 3) : TERM, { on: arriving(ev) })}${live ? '<i class="ax-caret"></i>' : ""}</pre>`
      },
      /* Every answer moves the story on: the prototype has one road past it. */
      perm: (ev) => `<div class="th-perm"><span class="q">${I.shield}<span>Allow <code>${esc(ev.target)}</code>?</span></span><button class="ax-btn solid" data-act="approve">Allow</button><button class="ax-btn" data-act="approve">Allow once</button><button class="ax-btn quiet" data-act="approve">Deny</button></div>`,
      prose: (ev) => `<div class="a-msg"><div class="prose"><p>${h.stream(ev.text, { on: arriving(ev), live: ev.state === "running" })}</p></div>${ev.insight ? `<aside class="th-insight"><span class="ax-lab">Insight</span><p class="ax-text">${h.md(ev.insight)}</p></aside>` : ""}</div>`,
      plan: (t) => `<div class="th-plan">${t.plan.map((td) => `<div class="th-todo" data-done="${td.done}" data-active="${td.active}"><span class="box">${td.done ? I.check : ""}</span><span class="txt">${esc(td.text)}</span></div>`).join("")}</div>`,
      planCount: (t) => `${t.plan.filter((td) => td.done).length}/${t.plan.length}`,
      foot: (t) => `<div class="th-foot">${I.clock}<span>${t.foot.dur}</span><i></i><span>${plural(t.foot.steps, "step", "steps")}</span>${t.foot.files ? `<i></i><span>${plural(t.foot.files, "file", "files")} changed</span>` : ""}<i></i><span>${t.foot.tokens} tokens</span></div>`,
      sugg: (t) => `<div class="th-sugg">${t.sugg.map((x) => `<button>${esc(x)}</button>`).join("")}</div>`,
      /* A setting a person changed is said in the transcript. */
      notice: (text) => `<div class="th-notice">${esc(text)}</div>`,
      /* The one line a live turn says about itself. */
      working: (t) => `<div class="th-work" style="${h.vt("working")}"><span class="orb"></span><span class="shimmer">${esc(t.now)}…</span><span class="ax-clock">${t.clock}</span></div>`,
      /* What a turn says when it is not simply working: a retry announced before
         its backoff, a hold at the last complete step, a failure with its doors. */
      tail: (s) =>
        s.tail.kind === "retrying"
          ? `<div class="th-work" data-s="retrying" style="${h.vt("working")}">${h.mark("retrying")}<span>Retrying in 4s, attempt 2 of 3</span><span class="ax-dim">the provider returned 529 (overloaded)</span></div>`
          : s.tail.kind === "held"
            ? `<div class="th-held" style="${h.vt("working")}"><div class="top">${I.pause}<span>Turn held: the provider returned 529 (overloaded)</span></div><p>It stopped at the last complete step and kept everything before it. Change the model or continue as it is.</p><div class="acts"><button class="ax-btn solid" data-act="clear">Continue</button><button class="ax-btn" data-ui="cfg=1">Change model</button></div></div>`
            : `<div class="th-held bad" style="${h.vt("working")}"><div class="top">${I.alert}<span>The turn failed: the request was too large for the model</span></div><p>400 context_length_exceeded. The attachment went inline; retrying as a file path sends a pointer instead.</p><div class="acts"><button class="ax-btn solid" data-act="clear">Retry</button><button class="ax-btn" data-act="clear">Retry as file paths</button><button class="ax-btn quiet" data-act="clear">Dismiss</button></div></div>`,
      summary: (events) => {
        const n = (k) => events.filter((e) => e.k === k).length
        const th = events.find((e) => e.t === "thought")
        const other = events.filter((e) => e.t === "step" && !["read", "search", "edit", "execute"].includes(e.k)).length
        return [
          th && (th.state === "running" ? "thinking" : `thought ${th.secs}`),
          n("read") && `read ${plural(n("read"), "file", "files")}`,
          n("search") && "searched",
          n("edit") && `edited ${plural(n("edit"), "file", "files")}`,
          n("execute") && `ran ${plural(n("execute"), "command", "commands")}`,
          other && `${plural(other, "other step", "other steps")}`,
        ].filter(Boolean).join(", ")
      },
      firstSentence: (text) => text.replace(/`/g, "").split(/(?<=\.) /)[0],

      ask: (a) => (a.ask ? `<span class="ax-ask" title="Answered by ${esc(a.ask.agent)} on ${esc(a.ask.profile)}"><i>${esc(a.ask.agent[0])}</i>${esc(a.ask.agent)} · ${esc(a.ask.profile)}</span>` : ""),
      /** `named` gives each segment its step's name, so it can morph into that step's tile. */
      segs: (run, named) =>
        `<span class="ax-segs" aria-label="${run.done} of ${run.total} steps done">${run.phases
          .map((p) => p.steps.map((x) => `<i class="ax-seg" data-s="${x.state}"${named ? ` style="${h.vt("step-" + x.id, "morph")}"` : ""}></i>`).join(""))
          .join("<b></b>")}</span>`,
      budgets: (run) =>
        `<div class="ax-budgets" role="group" aria-label="Budgets">${run.budgets
          .map((m) => `<div class="ax-meter"${m.ratio >= 0.8 ? " data-warn" : ""}><div class="top"><span>${m.label}</span><span>${m.reading}</span></div><div class="bar"><i style="width:${Math.min(100, Math.round(m.ratio * 100))}%"></i></div></div>`)
          .join("")}</div>`,
      gate: (g) => `<div class="ax-gate"><span class="q">${I.shield}${esc(g.text)}</span>${g.options.map((x, i) => `<button class="ax-btn${i ? "" : " solid"}" data-act="approve">${esc(x)}</button>`).join("")}</div>`,

      /* An opened worker: what it was asked, what it did, what it said back. */
      workerBody: (a) => {
        const live = a.state === "running"
        return `<div class="th-wbody">
          <div><span class="ax-lab">Brief</span><p class="ax-text">${h.md(a.brief)}</p></div>
          <div><span class="ax-lab">${live ? "Doing" : "Did"}</span>${h.acts(a.acts, live)}</div>
          ${live ? "" : `<div><span class="ax-lab">Report</span><p class="ax-text">${h.md(a.report)}</p></div>`}
          <div class="th-wfoot"><span>${esc(a.kind)} · ${esc(a.tokens)} tokens</span><span class="spacer"></span>${live ? `<button class="ax-btn quiet">${I.stop}Stop</button>` : ""}<button class="ax-btn">${I.open}Open thread</button></div>
        </div>`
      },
      /* What an opened run holds beyond its steps and budgets. A kit's to fill. */
      runMore: () => "",
      /* What is wrong with the thread itself, said once, over the composer. */
      banner: (s) => {
        const b = s.banner
        return `<div class="th-banner" data-tone="${b.tone}" style="${h.vt("banner", "morph")}">${I[b.icon] || I.alert}<div class="bn-text"><b>${esc(b.title)}</b><span>${esc(b.detail)}</span>${b.install ? `<code>${esc(b.install)}</code>` : ""}</div>${b.action ? `<button class="ax-btn solid" data-act="clear">${esc(b.action)}</button>` : ""}</div>`
      },

      /* ── The panels: Changes, Agents, Details, Trace ── */
      panelBody: (s, tab) => {
        if (tab === "changes") {
          if (!s.changes.length) return s.editing ? o.skel("diff") : `<p class="pn-empty">No changes yet. Files the agent edits are listed here.</p>`
          const add = s.changes.reduce((n, c) => n + c.add, 0)
          const del = s.changes.reduce((n, c) => n + c.del, 0)
          return `${s.changes.map((c) => `<div class="pn-row"><span class="th-kind" data-k="edit">${I.edit}</span><span class="pn-t mono">${esc(c.file)}</span><span class="pn-add">+${c.add}</span><span class="pn-del">-${c.del}</span></div>`).join("")}
            <pre class="th-diff">${h.lines(DIFF, { on: false })}</pre>
            <div class="pn-foot"><span>+${add} -${del} in ${plural(s.changes.length, "file", "files")}</span><span class="spacer"></span><button class="ax-btn">${I.branch}Commit…</button></div>`
        }
        if (tab === "agents") {
          if (!s.agents.length) return `<p class="pn-empty">Nothing has been handed off in this thread.</p>`
          return `${s.agents.map((a) => `<div class="pn-row" data-s="${a.state}">${h.mark(a.state)}<span class="pn-t">${a.title}</span>${o.ask(a)}<span class="ax-clock">${a.clock}</span></div>`).join("")}
            ${s.run ? `<div class="pn-row" data-s="${s.run.status}">${h.mark(s.run.status === "completed" ? "done" : s.run.status)}<span class="pn-t"><b>${s.run.name}</b></span>${h.badge(s.run.status === "completed" ? "done" : s.run.status, s.run.word)}<span class="ax-clock">${s.run.done}/${s.run.total}</span></div>
            ${s.run.steps.map((x) => `<div class="pn-row sub" data-s="${x.state}">${h.mark(x.state)}<span class="pn-t">${x.name}</span><span class="ax-clock">${x.clock}</span></div>`).join("")}` : ""}`
        }
        if (tab === "details") {
          const rows = [["Agent", "Daedalus Agent"], ["Profile", "Default"], ["Model", s.config.model], ["Effort", s.config.effort], ["Mode", s.config.mode], ["Persona", CLASSIFIED.persona], ["Turns", String(s.turns.length)], ["Model calls", String(s.calls)], ["Tools", "4 MCP servers"]]
          return `<div class="pn-kv">${rows.map(([k, v]) => `<span>${k}</span><b>${esc(v)}</b>`).join("")}</div>
            <div class="ax-meter"><div class="top"><span>Context</span><span>${s.context}% of 200k</span></div><div class="bar"><i style="width:${s.context}%"></i></div></div>`
        }
        if (!s.calls) return `<p class="pn-empty">No model calls yet.</p>`
        return `${Array.from({ length: s.calls }, (_, i) => `<div class="pn-row"><span class="pn-n">#${i + 1}</span><span class="pn-t mono">${esc(s.config.model)}</span><span class="ax-clock">${(8.4 + i * 3.7).toFixed(1)}k in · ${180 + i * 95} out</span><span class="ax-clock">${(1.2 + (i % 4) * 0.6).toFixed(1)}s</span></div>`).join("")}
          ${s.turnActive ? `<div class="pn-row">${o.skel("rows", 1)}</div>` : ""}`
      },
      /* The panel is its indicator, grown: it carries the indicator's name, so
         opening one is that pill becoming the panel. */
      panel: (s) => {
        const tab = h.ui("panel", "")
        return `
          <section class="th-panel" style="${h.vt("ind-" + tab, "morph lift")}">
            <header><div class="pn-tabs" role="tablist">${PANELS.map(([id, label]) => `<button role="tab" data-ui="panel=${id}" aria-selected="${id === tab}">${label}</button>`).join("")}</div><button class="pn-x" data-ui="panel=" aria-label="Close panel">${I.x}</button></header>
            <div class="pn-body">${o.panelBody(s, tab)}</div>
          </section>`
      },

      /**
       * A turn, block by block. A variant says how it draws a run of work, the
       * workers and the run (`parts.work/workers/run`), and may say how a
       * passage of prose, a steer, the plan, a live turn's tail and a turn that
       * is no longer the newest are drawn (`prose`, `steer`, `plan`, `live`,
       * `past`); the rest is the same on every page. A past turn the reader
       * opened (`turn-<id>`) is drawn whole.
       */
      turn: (t, s, parts) => {
        if (!t.latest && parts.past && h.ui("turn-" + t.id, "") !== "1") return parts.past(t, s)
        const out = [(parts.bubble || o.bubble)(t, s)]
        if (!t.latest && parts.past) out.push(`<div><button class="ax-btn quiet" data-ui="turn-${t.id}=">${I.chev}Fold this turn</button></div>`)
        t.blocks.forEach((b) =>
          out.push(
            b.type === "work" ? parts.work(b, t, s)
            : b.type === "prose" ? (parts.prose ? parts.prose(b.ev, t, s) : h.row("p-" + b.ev.id, o.prose(b.ev)))
            : b.type === "steer" ? (parts.steer ? parts.steer(b.ev, t, s) : o.steer(b.ev))
            : b.type === "workers" ? parts.workers(s, t)
            : parts.run(s, t)
          )
        )
        if (t.plan && parts.plan) out.push(parts.plan(t, s))
        if (t.live && s.tail) out.push(o.tail(s))
        else if (t.live && parts.live) out.push(parts.live(t, s))
        if (t.foot) out.push((parts.foot || ((x) => h.row("foot-" + x.id, o.foot(x) + (x.sugg ? o.sugg(x) : ""))))(t, s))
        return out.join("")
      },
      /** Every turn, the notice that sits between the first two, and any setting changed since. */
      thread: (s, parts) => s.turns.map((t, i) => o.turn(t, s, parts) + (i === 0 ? o.notice(s.notice) : "")).join("") + o.notices(s),
      notices: (s) => s.notices.map((text, i) => `<div style="${h.vt("note-" + i)}">${o.notice(text)}</div>`).join(""),
    }
    KITS.forEach((kit) => kit(o, h))
    return o
  }

  const PANELS = [["changes", "Changes"], ["agents", "Agents"], ["details", "Details"], ["trace", "Trace"]]
  const ic = ST.ic
  const GEAR = ic('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>')

  /* ── The composer ──
     The app's own: a pile above the textarea for what is about to be sent (the
     classification, attachments, a staged setting, the queue), the editor with
     its enhance and voice keys, and a foot that holds the thread's settings on
     one side and its readings on the other. What is typed and what is queued
     carry the name of the message they will become, so sending is a morph. */
  function composer(s, v, h) {
    const c = s.composer
    const open = h.ui("panel", "")
    const cfg = h.ui("cfg", "") === "1"
    const sheet = open && v.panels !== "side" && v.panels !== "own"
    /* A reading in the foot: one that opens a panel is that panel, shrunk. */
    const ind = (tab, icon, label, title) =>
      open === tab ? "" : `<button class="th-ind" data-ui="panel=${tab}" title="${title}" style="${h.vt("ind-" + tab, "morph")}">${icon}<span class="lbl">${label}</span></button>`
    const live = s.agents.filter((a) => a.state === "running").length + (s.run ? s.run.live.length : 0)
    const add = s.changes.reduce((n, x) => n + x.add, 0)
    const del = s.changes.reduce((n, x) => n + x.del, 0)
    const planned = s.turns.find((t) => t.plan && t.latest)
    const stagedText = s.staged ? Object.entries(s.staged).map(([k, val]) => `${k[0].toUpperCase() + k.slice(1)} to <b>${esc(val)}</b>`).join(", ") : ""
    const b = s.banner
    return `
    <div class="dock"><div class="composer">
      ${b ? h.banner(s) : ""}
      ${sheet ? o_panel(s, h) : ""}
      ${cfg ? `
      <div class="cf-menu" style="${h.vt("cfg", "morph lift")}">
        <div class="cf-h"><span>This thread's settings</span><span class="ax-dim">a pick is staged, then applied</span><button class="pn-x" data-ui="cfg=" aria-label="Close">${I.x}</button></div>
        <div class="cf-groups">${Object.entries(OPTIONS).map(([key, list]) => `
          <div class="cf-g"><span class="ax-lab">${key}</span>${list.map((val) => {
            const picked = s.staged && s.staged[key] !== undefined ? s.staged[key] : s.config[key]
            return `<button class="cf-opt" role="menuitemradio" aria-checked="${picked === val}" data-act="pick:${key}=${val}">${picked === val ? I.check : "<i></i>"}<span>${esc(val)}</span>${s.config[key] === val ? '<em>current</em>' : ""}</button>`
          }).join("")}</div>`).join("")}
        </div>
        <div class="cf-rows"><span>${I.spark}Persona <b>${CLASSIFIED.persona}</b></span><span>${I.other}Tools <b>4 servers</b></span><span>${I.list}Draw answers as UI <b>on</b></span></div>
      </div>` : ""}
      ${v.above ? v.above(s, h) : ""}
      <div class="composer-card" style="${h.vt("composer")}">
        ${c.suggest || c.files.length || s.staged || c.queue.length ? `
        <div class="ax-queue">
          ${c.suggest ? `<div class="qrow th-sug">${I.spark}<span class="q-grow">Looks like a job for <b>${esc(c.suggest.persona)}</b> <span class="ax-dim">${esc(c.suggest.match)} match: ${esc(c.suggest.why)}</span></span><button class="ax-btn">Use</button><span class="x">${I.x}</span></div>` : ""}
          ${c.files.length ? `<div class="qrow">${c.files.map((name, i) => `<span class="th-file" style="${h.vt("att-" + i, "morph")}">${I.clip}${esc(name)}</span>`).join("")}</div>` : ""}
          ${s.staged ? `<div class="qrow th-staged" style="${h.vt("staged", "morph")}">${GEAR}<span class="q-grow">${stagedText} <span class="ax-dim">${s.turnActive ? "takes effect at the next step" : "takes effect on your next message"}</span></span><button class="ax-btn solid" data-act="apply">Apply now</button><button class="ax-btn quiet" data-act="cancel">Cancel</button></div>` : ""}
          ${c.queue.map((q) => `<div class="qrow"><span class="q-text q-grow" style="${h.vt("msg-" + q.id, "morph")}">${esc(q.text)}</span><span class="ax-dim q-when">queued</span><button class="ax-btn quiet" title="Send into the running work instead of after it">Send now</button><span class="x">${I.x}</span></div>`).join("")}
        </div>` : ""}
        <div class="tbox">
          <button class="pill th-key" title="Attach, mention, add a command">${I.plus}</button>
          ${c.text ? `<div class="ph typed"><span class="q-text" style="${h.vt("msg-" + c.text.id, "morph")}">${esc(c.text.text)}</span></div>` : `<div class="ph">${esc(c.placeholder)}</div>`}
          <button class="pill th-key th-opt" title="Enhance this prompt">${I.spark}</button>
          <button class="pill th-key th-opt" title="Voice note">${I.mic}</button>
          ${c.text && c.stop
            ? `<button class="ax-btn" data-act="next" title="Send after this turn (Enter)">Queue</button><button class="ax-btn solid" data-act="next" title="Send into this turn (Cmd+Enter)">Steer</button>`
            : `<button class="send${c.text ? " on" : ""}"${c.text ? ' data-act="next" title="Send"' : c.stop ? ' title="Stop the turn (Esc)"' : ""}>${c.stop && !c.text ? I.stop : I.up}</button>`}
        </div>
        <div class="ax-foot">
          <button class="pill th-proj"><span class="mk" style="background:oklch(0.55 0.18 292)">D</span><span class="lbl">daedalus-harness</span></button>
          ${cfg ? "" : `<button class="th-ind th-cfg" data-ui="cfg=1" title="Model, effort and mode" style="${h.vt("cfg", "morph")}">${I.cpu}<span>${esc(s.config.model)}</span><span class="lbl">· ${esc(s.config.effort)} · ${esc(s.config.mode)}</span></button>`}
          <span class="spacer"></span>
          ${v.foot ? v.foot(s, h) : ""}
          <span class="th-inds">
            ${planned ? `<span class="th-ind plain" title="Plan">${I.list}<span class="lbl">${planned.plan.filter((td) => td.done).length}/${planned.plan.length}</span></span>` : ""}
            ${s.changes.length || s.editing ? ind("changes", I.diff, s.changes.length ? `+${add} -${del}` : "…", "Changes") : ""}
            ${s.agents.length ? ind("agents", I.users, live ? `${live} running` : `${s.agents.length + (s.run ? 1 : 0)}`, "Agents") : ""}
            ${s.calls ? ind("trace", I.activity, `${s.calls}`, "Trace: model calls") : ""}
            ${ind("details", '<span class="ring" style="--pct:' + s.context + '%"></span>', `${s.context}%`, "Details and context")}
          </span>
        </div>
      </div>
    </div></div>`
  }
  /* The composer is built outside `helpers`, so it reaches the panel through `h`. */
  const o_panel = (s, h) => h.panel(s)

  /* The transcript before there is one: shapes where the rows will be. */
  const opening = (h) => `
    <div class="sk-thread" aria-busy="true">
      <div class="sk-bubble">${h.skel("text", 2)}</div>
      ${h.skel("rows", 1)}${h.skel("text")}
      <div class="sk-bubble">${h.skel("text", 1)}</div>
      ${h.skel("rows", 2)}${h.skel("text", 2)}
    </div>
    <div class="th-work" style="${h.vt("opening")}"><span class="orb"></span><span class="shimmer">Starting Daedalus Agent…</span><span class="ax-dim">replaying the journal</span></div>`

  const STORY = {
    beats: BEATS,
    toggles: [
      { id: "trouble", key: "e", icon: I.alert, label: "State", values: TROUBLES, title: "What the thread is when something is wrong: opening, reconnecting, retrying, held, a failed turn, an agent that will not start, archived" },
      { id: "pause", key: "p", icon: I.pause, label: "Pause run", title: "Pause the run: a state, not a cancel" },
      { id: "fail", key: "f", icon: I.cross, label: "Fail e2e", title: "Make the run's last step fail" },
    ],
    /* A panel and the settings menu stay open across beats: they are the reader's. */
    keep: ["panel", "cfg"],
    state,
    helpers,
    flow: (s, v, h) => (s.opening ? opening(h) : v.flow(s, h)),
    dock: composer,
    /* Beside the transcript: a variant's own pane, or the open panel. */
    side: (s, v, h) => (v.side ? v.side(s, h) : v.panels === "side" && h.ui("panel", "") ? h.panel(s) : ""),
    actions: {
      /* The places a reader moves the story from inside the design: the
         permission, and the run's gate. */
      approve: (S, setBeat) => (S.beat === 5 || S.beat === TURN_ENDS) && setBeat(S.beat + 1),
      /* Every pick on a started thread is staged, never taken. */
      pick: (S, _, arg) => {
        const [key, val] = arg.split("=")
        const staged = Object.assign({}, S.flags.staged)
        if (Object.assign({}, CONFIG, S.flags.config)[key] === val) delete staged[key]
        else staged[key] = val
        S.flags.staged = staged
      },
      apply: (S) => {
        const staged = S.flags.staged || {}
        S.flags.config = Object.assign({}, S.flags.config, staged)
        S.flags.notices = (S.flags.notices || []).concat(Object.entries(staged).map(([k, val]) => `${k[0].toUpperCase() + k.slice(1)} changed to ${val}`))
        S.flags.staged = null
      },
      cancel: (S) => (S.flags.staged = null),
      clear: (S) => (S.flags.trouble = ""),
    },
  }

  window.TH = {
    mount: (variant) => ST.mount(STORY, variant), page: ST.page, I, ic,
    /* For the kits: the story's slots, its extra events, helper hooks, the
       default composer and the story's own data. */
    story: STORY, extra: EXTRA, kits: KITS, composer, opening,
    data: { BEATS, TURN_ENDS, NEXT_TURN, DIFF, TERM, CLASSIFIED, ATTACHED, CONFIG, OPTIONS, CHANGES, PANELS, TROUBLES, BANNERS, GATE, U_B, QUEUED, STEER },
  }
})()
