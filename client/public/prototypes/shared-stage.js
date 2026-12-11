/* ── The stage: beats, controls, the morph and the stream, for the T-prototypes ──
   A prototype here is a *story* played by a *variant*. The story is the same
   for every page (`shared-thread.js`): its beats,
   and what is true at each. The variant is one page's design: what is drawn at
   a beat, and which elements are the same thing from one beat to the next.

     story   = { beats, toggles?, state(S), helpers?(h), actions?, dock(s, v, h), side?, over?, flow?, keep? }
     variant = { title, caption, flow(s, h), above?(s, h), foot?(s, h), keep? }

   `flow` is the transcript column; the story's `dock` is the composer (with the
   variant's `above` and `foot` slots in it) and its `side` the pane beside the
   transcript. `ST.mount` re-renders all of them inside one view transition, so a variant never animates anything by hand: it names what
   should morph (`h.vt(name, "morph")`) and the browser moves and resizes the
   old box into the new one. In the app that is `motion`'s `layoutId`, which the
   transcript already ships; the names used here are the layout ids a wired
   version would carry.

   Classic script, after `shared-transcript.js` (it borrows `TX`). */
(function () {
  const esc = TX.esc
  const md = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>")
  const ic = (d) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`
  const I = Object.assign({}, TX.I, {
    flow: ic('<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/><path d="M10 6.5h4a3 3 0 0 1 3 3V14"/>'),
    pause: ic('<path d="M9 5v14M15 5v14"/>'),
    stop: ic('<rect x="6" y="6" width="12" height="12" rx="2"/>'),
    retry: ic('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
    cross: ic('<path d="M6 6l12 12M18 6 6 18"/>'),
    dash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="3 4.4"><circle cx="12" cy="12" r="8"/></svg>',
    open: ic('<path d="M8 16 16 8M9 8h7v7"/>'),
    prev: ic('<path d="m15 18-6-6 6-6"/>'),
    next: ic('<path d="m9 18 6-6-6-6"/>'),
    down: ic('<path d="M12 5v14M6 13l6 6 6-6"/>'),
    reset: ic('<path d="M4 12a8 8 0 1 0 2.3-5.7"/><path d="M4 4v6h6"/>'),
    clock: ic('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
    mic: ic('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
    branch: ic('<circle cx="6" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="8" r="2.2"/><path d="M6 7.2v9.6M18 10.2c0 4-6 3-12 6.6"/>'),
    cpu: ic('<rect x="6" y="6" width="12" height="12" rx="2.5"/><path d="M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3"/>'),
    users: ic('<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M16 5.2a3.2 3.2 0 0 1 0 5.6M18 14.4c1.8.9 3 2.9 3 5.6"/>'),
    activity: ic('<path d="M3 12h4l3-8 4 16 3-8h4"/>'),
    diff: ic('<path d="M12 4v8M8 8h8M8 18h8"/>'),
    wifi: ic('<path d="M3 9a14 14 0 0 1 18 0M6.5 12.5a9 9 0 0 1 11 0M10 16a4 4 0 0 1 4 0M12 19.5h.01"/>'),
    power: ic('<path d="M12 3v9M6.3 7a8 8 0 1 0 11.4 0"/>'),
  })
  const WORD = {
    pending: "Queued", running: "Running", retrying: "Retrying", awaiting: "Needs approval",
    done: "Done", failed: "Failed", paused: "Paused", completed: "Finished", held: "Held",
  }

  /* ── The pieces every story shares ── */
  const vt = (name, cls) => `view-transition-name:${name};${cls ? `view-transition-class:${cls};` : ""}`
  const mark = (st) =>
    `<span class="ax-mark" data-s="${st}">${
      st === "running" ? '<i class="ax-spin"></i>'
      : st === "retrying" ? I.retry
      : st === "awaiting" ? I.shield
      : st === "done" || st === "completed" ? I.check
      : st === "failed" ? I.cross
      : st === "paused" || st === "held" ? I.pause
      : I.dash
    }</span>`
  const badge = (st, text) => `<span class="ax-badge" data-s="${st}">${esc(text || WORD[st])}</span>`
  const acts = (list, live) =>
    `<ul class="ax-acts">${list.map((t, i) => `<li${live && i === list.length - 1 ? ' class="shimmer"' : ""}>${esc(t)}</li>`).join("")}</ul>`
  /* Text that arrives: each word (or line) fades in after the one before it.
     `on` is whether it is arriving *now*; text that arrived on an earlier beat
     is drawn whole. A code span is one token, so it never breaks mid-name. */
  const stream = (text, o) => {
    const opts = o || {}
    let i = 0
    const body = (String(text).match(/`[^`]+`|\S+|\s+/g) || [])
      .map((t) => (/^\s+$/.test(t) ? t : opts.on ? `<span class="sw" style="--i:${Math.min(i++, 110)}">${md(t)}</span>` : md(t)))
      .join("")
    return body + (opts.live ? '<i class="ax-caret"></i>' : "")
  }
  const lines = (list, o) =>
    list.map((l, i) => `<span class="sl${l.c ? " " + l.c : ""}"${o && o.on ? ` style="--i:${i}"` : " data-still"}>${esc(l.t)}</span>`).join("")
  const STREAMS = ["fade", "blur", "rise", "type"]

  /* A transcript row, named so that it slides when a row above it grows. */
  const row = (name, html) => `<div class="ax-row" style="${vt("row-" + name)}">${html}</div>`

  const controls = (story, v) => `
    <div class="ax-ctl">
      <div class="bar">
        <button data-act="prev" title="Previous beat (left arrow)">${I.prev}</button>
        <button data-act="play" title="Play the story (space)" data-play>${I.play}<span class="hide-sm">Play</span></button>
        <button data-act="next" title="Next beat (right arrow)">${I.next}</button>
        <span class="beats">${story.beats.map((name, i) => `<button data-beat="${i}" title="${i + 1}. ${name}" aria-label="${name}"></button>`).join("")}</span>
        <span class="label" data-label></span>
        <span class="sep"></span>
        ${(story.toggles || []).map((t) => `<button data-act="${t.id}" data-toggle aria-pressed="false" title="${esc(t.title)} (${t.key})">${t.icon}<span class="hide-sm" data-toggle-label>${esc(t.label)}</span></button>`).join("")}
        <button data-act="stream" title="How arriving text is drawn (s)"><span data-stream-label></span></button>
        <button data-act="reset" title="Back to the first beat (r)">${I.reset}</button>
      </div>
      <div class="ax-cap"><b>${esc(v.title)}</b> · ${v.caption} · <a href="./index.html">all prototypes</a></div>
    </div>`

  function mount(story, variant) {
    const S = { beat: 0, flags: {}, ui: {}, stream: 0 }
    const last = story.beats.length - 1
    const toggles = story.toggles || []
    /* True for the first drawing of a beat: what streams, streams once, and a
       fold opened on the same beat does not replay it. */
    let fresh = true
    const h = {
      vt, mark, badge, acts, row, esc, md, I, WORD, stream, lines,
      fresh: () => fresh,
      ui: (key, fallback) => (S.ui[key] === undefined ? fallback : S.ui[key]),
    }
    Object.assign(h, story.helpers ? story.helpers(h) : {})

    const flowEl = document.querySelector("[data-flow]")
    const dockEl = document.querySelector("[data-dock]")
    const scroller = document.querySelector(".tv-scroll")
    const panelEl = document.querySelector(".panel")
    /* The pane beside the transcript: a column where there is room for one, a
       sheet over the foot of the thread where there is not. */
    panelEl.insertAdjacentHTML("beforeend", '<aside class="ax-side" data-side></aside>')
    const sideEl = panelEl.querySelector("[data-side]")
    /* What floats over the thread: a menu, a dialog, a rail, a toolbar. */
    panelEl.insertAdjacentHTML("beforeend", '<div class="ax-over" data-over></div>')
    const overEl = panelEl.querySelector("[data-over]")
    panelEl.insertAdjacentHTML("beforeend", controls(story, variant))
    const ctl = document.querySelector(".ax-ctl")
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
    let follow = true
    let timer = null

    const paint = () => {
      const s = story.state(S)
      /* A paused run's clocks stand still, and so does what moves for it. */
      document.body.toggleAttribute("data-paused", !!s.paused)
      document.body.dataset.stream = STREAMS[S.stream]
      flowEl.innerHTML = story.flow ? story.flow(s, variant, h) : variant.flow(s, h)
      dockEl.innerHTML = story.dock(s, variant, h)
      const side = story.side ? story.side(s, variant, h) : ""
      sideEl.innerHTML = side
      panelEl.toggleAttribute("data-side-open", !!side)
      overEl.innerHTML = story.over ? story.over(s, variant, h) : ""
      fresh = false
      ctl.querySelector("[data-stream-label]").textContent = `Stream: ${STREAMS[S.stream]}`
      ctl.querySelector("[data-label]").textContent = `${S.beat + 1}/${last + 1} · ${story.beats[S.beat]}`
      ctl.querySelectorAll("[data-beat]").forEach((el, i) => (el.dataset.on = i === S.beat ? "now" : i < S.beat ? "past" : ""))
      ctl.querySelectorAll("[data-toggle]").forEach((el) => {
        const t = toggles.find((x) => x.id === el.dataset.act)
        const value = S.flags[t.id]
        el.setAttribute("aria-pressed", String(!!value))
        /* A control with several values says which one it is on. */
        if (t.values) el.querySelector("[data-toggle-label]").textContent = value ? `${t.label}: ${value}` : t.label
      })
      ctl.querySelector("[data-play]").innerHTML = `${timer ? I.pause : I.play}<span class="hide-sm">${timer ? "Stop" : "Play"}</span>`
      /* The transcript reserves what the composer covers, as the app's does. */
      scroller.style.setProperty("--dock-h", `${Math.min(300, dockEl.querySelector(".dock").offsetHeight)}px`)
      if (follow) scroller.scrollTop = scroller.scrollHeight
      follow = false
    }
    /** Change something, then draw it — as one morph where the browser can. */
    const go = (mutate, stick) => {
      const before = S.beat
      mutate()
      /* The transcript follows its foot when the story moves on, not when a
         fold is opened in the middle of it. */
      follow = stick === "beat" ? S.beat !== before : !!stick
      if (!document.startViewTransition || reduced.matches) return paint()
      /* A click that lands mid-morph skips the one in flight: its state is
         already drawn, so that rejection is not a failure. Any other one is
         (two elements sharing a name, say) and is left to be seen. */
      document.startViewTransition(paint).ready.catch((err) => {
        if (err.name !== "AbortError") throw err
      })
    }
    const setBeat = (n) => {
      const next = Math.max(0, Math.min(last, n))
      if (next === S.beat) return false
      /* A beat's own defaults win over what was opened on the last one, except
         the choices a variant says are the reader's to keep. */
      const kept = {}
      ;(story.keep || []).concat(variant.keep || []).forEach((k) => S.ui[k] !== undefined && (kept[k] = S.ui[k]))
      S.ui = kept
      S.beat = next
      fresh = true
      return true
    }
    const stopPlay = () => { clearInterval(timer); timer = null }
    const ACT = {
      prev: () => { stopPlay(); go(() => setBeat(S.beat - 1), true) },
      next: () => { stopPlay(); go(() => setBeat(S.beat + 1), true) },
      play: () => {
        if (timer) return go(stopPlay)
        if (S.beat === last) setBeat(0)
        timer = setInterval(() => {
          if (S.beat >= last) return go(stopPlay)
          go(() => setBeat(S.beat + 1), true)
        }, 2400)
        go(() => {}, true)
      },
      reset: () => { stopPlay(); go(() => { S.ui = {}; S.flags = {}; S.beat = 0; fresh = true }, true) },
      /* Switching the style replays the beat's stream, so it can be compared. */
      stream: () => go(() => { S.stream = (S.stream + 1) % STREAMS.length; fresh = true }),
    }
    toggles.forEach((t) => (ACT[t.id] = () => go(() => {
      if (!t.values) return (S.flags[t.id] = !S.flags[t.id])
      /* Off, then each value in turn, then off again. */
      const at = t.values.indexOf(S.flags[t.id])
      S.flags[t.id] = at + 1 < t.values.length ? t.values[at + 1] : ""
    })))
    /* What a reader does from inside the design — answering a gate, say. */
    Object.entries(story.actions || {}).forEach(([name, run]) => (ACT[name] = (arg) => go(() => run(S, setBeat, arg), "beat")))

    document.addEventListener("click", (e) => {
      const beat = e.target.closest("[data-beat]")
      if (beat) { stopPlay(); return go(() => setBeat(+beat.dataset.beat), true) }
      const act = e.target.closest("[data-act]")
      if (act) {
        /* `name:arg` — a pick names what was picked. */
        const cut = act.dataset.act.indexOf(":")
        const name = cut < 0 ? act.dataset.act : act.dataset.act.slice(0, cut)
        return ACT[name] && ACT[name](cut < 0 ? undefined : act.dataset.act.slice(cut + 1))
      }
      const set = e.target.closest("[data-ui]")
      if (!set) return
      const at = set.dataset.ui.indexOf("=")
      go(() => (S.ui[set.dataset.ui.slice(0, at)] = set.dataset.ui.slice(at + 1)))
    })
    const KEYS = { ArrowRight: "next", ArrowLeft: "prev", " ": "play", r: "reset", s: "stream" }
    toggles.forEach((t) => (KEYS[t.key] = t.id))
    document.addEventListener("keydown", (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest("input, textarea")) return
      if (!KEYS[e.key]) return
      e.preventDefault()
      ACT[KEYS[e.key]]()
    })
    TX.theme()
    paint()
  }

  /** The shell every page is: sidebar, tab strip, one transcript, one dock. */
  function page(title) {
    document.querySelector("[data-tabs]").innerHTML = TX.tabs(title)
    TX.sidebar(document.querySelector("[data-sidebar]"))
  }

  window.ST = { mount, page, I, WORD, ic }
})()
