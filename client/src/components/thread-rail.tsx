/* ── Turn rail ──
   A column of thin tick marks along the transcript's left edge, centred in
   it, one per turn: hover to preview it, click to jump to it. On a touch
   screen the same
   strip is a scrubber — press it, and the tick under your finger lights up
   with its card; slide, and the selection walks the marks one detent at a
   time (the card names each as it passes); let go, and the transcript jumps
   there. A press that never moves is a tap and jumps where it landed, which is
   the mouse behaviour too, so there is one rail to learn. The preview is the
   native popover anchored to the rail band — an invisible trigger over the
   band gives the Positioner geometry to measure — and it flips and shifts off
   the window edges, so no half of the message can end up under the window.
   A long thread is a
   scroll bar with no landmarks on it — this is the table of contents, and the
   only landmarks that mean anything in a conversation are the times you spoke.

   It is an absolute overlay on the transcript's edge, centred in the view, so
   it adds no size to anything. A mouse gets the left edge; a finger gets the
   right, because the left is the OS back-swipe on both phones and the right is
   where the thumb already is. The marks hug that edge and grow inward, so a
   resting mark stays inside the transcript's gutter and never over its text.
   `pointer-events-none` outside the strip itself keeps it from eating
   transcript taps. It needs the
   MessageScroller Provider above the composer for
   `scrollToMessage`/`currentAnchorId` — thread-view lifts the provider to the
   grid root for exactly that.

   The tick list is the journal's, not the transcript's: `attached` carries
   every turn, and each resolves to its row id through `turnId`. Live turns newer than the attach — and untagged bubbles a load replay left
   behind — are on screen but in no server list, so they ride at the end.

   Ported from https://github.com/lcthe/dsh-timeline-rail (MIT), but only the
   idea and the geometry survive the trip. That plugin walks
   `[data-chat-anchor-key]` nodes and mutates `scrollTop` by hand because its
   host gives it nothing else; ours asks the scroller, which already knows every
   message's id (`MessageScrollerItem messageId=…` in thread-view) and which one
   the reader is currently anchored on. Two hooks replace its DOM archaeology. */
import * as React from "react"
import { useFollowPlaced, useFollowRelease, useTranscriptJump } from "@/components/thread-view/dormant"
import { Panel, PanelContent, PanelTrigger } from "@/components/ui/panel"
import { useCoarsePointer } from "@/hooks/use-device"
import type { TurnTick } from "@daedalus/protocol"
import type { ThreadItem } from "@/lib/store"
import { cn } from "@/lib/utils"
import { dominantTextDir } from "@/lib/text-direction"

/** Vertical pitch, in px — mark plus gap, packed dense so the column reads
    as a ruler rather than a dotted list and a long thread still fits the
    card. It is also each tick's hit height: the rows tile the strip with
    nothing between them, so every pixel of it belongs to the nearest mark
    and a 1px line is a whole row's click target. */
const PITCH = 4

/** The same, for a finger. Precision on touch comes from the slide, not from
    landing on a mark, but the detents cannot be hair-fine either: a held thumb
    wobbles a couple of px, and a pitch that fine would let the wobble walk the
    selection on its own. A little coarser than the cursor's keeps a sweep
    measurable without spacing the marks out again. */
const PITCH_COARSE = 6

/** Movement, in px, before a press counts as a scrub rather than a tap. Below
    it the pointerup steps aside and lets the click do the jumping. */
const SCRUB_SLOP = 3

/** How far inside the strip's ends a held pointer starts dragging the overflow
    along with it, in px — and how fast, as a fraction of the overshoot. */
const EDGE_BAND = 36
const EDGE_SPEED = 0.35

/** A resting mark's length, in px, from the prompt's length — a long ask
    reads as a longer mark, which is what makes the column a map rather than a
    ruler of identical lines. Bounded to stay inside the transcript's gutter. */
function restWidth(text: string): number {
  return 4 + Math.min(6, Math.round(text.length / 60))
}

/** A turn's first words, for the pill a tick grows into: one line, without the
    quote marks of a quoted passage or the blocks a send appends. */
function firstWords(text: string): string {
  const line = text
    .split("\n")
    .map((part) => part.replace(/^>\s?/, "").trim())
    .find((part) => part && !part.startsWith("<"))
  return (line ?? "").replace(/\s+/g, " ").slice(0, 90)
}

interface Tick {
  /** Row id of the user bubble — null until it has been folded. */
  id: string | null
  turnId: string | null
  /** Its place in the server's log; null for one the server has not listed. */
  seq: number | null
  /** 1-based, as the preview card labels it. */
  n: number
  text: string
  /** Everything the agent said before the next user turn — the answer that
      turn got, which is usually how you recognise which turn it was. */
  reply: string
}

/**
 * The journal's turn list merged with what's on screen: server turns keep
 * their order and carry excerpts, loaded ones resolve to row ids with full
 * text. Reads the same `ThreadItem[]` the transcript renders rather than a
 * second store, so the rail cannot disagree with what is on screen.
 */
function buildTicks(server: TurnTick[], items: ThreadItem[]): Tick[] {
  if (server.length === 0) {
    // An older server sends no list — ticks from what's on screen only.
    const ticks: Tick[] = []
    for (const item of items) {
      if (item.kind === "user") {
        ticks.push({
          id: item.id,
          turnId: item.turnId ?? null,
          seq: null,
          n: ticks.length + 1,
          text: item.text,
          reply: "",
        })
      } else if (item.kind === "agent" && !item.parentId && ticks.length > 0) {
        // The thread's own reply — a subagent's prose is its report, not the answer.
        const tick = ticks[ticks.length - 1]
        tick.reply = tick.reply ? `${tick.reply}\n${item.text}` : item.text
      }
    }
    return ticks
  }
  /* A message steered into a turn says the turn's id again, so a turn has as many
     rows as it was sent messages. */
  const loadedByTurn = new Map<string, { index: number; id: string; text: string }[]>()
  const untagged: { index: number; id: string; text: string }[] = []
  items.forEach((item, index) => {
    // A borrowed one is not drawn: its row comes with its page.
    if (item.kind !== "user" || item.borrowed) return
    if (item.turnId) {
      const rows = loadedByTurn.get(item.turnId)
      const row = { index, id: item.id, text: item.text }
      if (rows) rows.push(row)
      else loadedByTurn.set(item.turnId, [row])
    } else {
      untagged.push({ index, id: item.id, text: item.text })
    }
  })
  /* The loaded answer between one prompt and the next — full text where the
     server's excerpt only previews. */
  const replyBetween = (fromIndex: number): string => {
    const parts: string[] = []
    for (let k = fromIndex + 1; k < items.length; k++) {
      const it = items[k]
      if (it.kind === "user") break
      if (it.kind === "agent" && !it.parentId) parts.push(it.text)
    }
    return parts.join("\n")
  }
  const listed = new Map<string, number>()
  for (const { turnId } of server) listed.set(turnId, (listed.get(turnId) ?? 0) + 1)
  const met = new Map<string, number>()
  const ticks: Tick[] = server.map((t, i) => {
    const rows = loadedByTurn.get(t.turnId) ?? []
    const nth = met.get(t.turnId) ?? 0
    met.set(t.turnId, nth + 1)
    /* Fewer rows than were listed: it is the first of them that are not loaded. */
    const row = rows[nth - Math.max(0, listed.get(t.turnId)! - rows.length)]
    if (row) {
      return {
        id: row.id,
        turnId: t.turnId,
        seq: t.seq,
        n: i + 1,
        text: row.text,
        reply: replyBetween(row.index) || t.reply,
      }
    }
    return { id: null, turnId: t.turnId, seq: t.seq, n: i + 1, text: t.text, reply: t.reply }
  })
  for (const [turnId, rows] of loadedByTurn) {
    /* The turns taken since the list was sent, and what was steered into them. */
    for (const row of rows.slice(listed.get(turnId) ?? 0)) {
      ticks.push({
        id: row.id,
        turnId,
        seq: null,
        n: ticks.length + 1,
        text: row.text,
        reply: replyBetween(row.index),
      })
    }
  }
  for (const row of untagged) {
    ticks.push({
      id: row.id,
      turnId: null,
      seq: null,
      n: ticks.length + 1,
      text: row.text,
      reply: replyBetween(row.index),
    })
  }
  return ticks
}

/* Memoized: the transcript re-renders per streamed token and none of these
   props move with one (`items` is deferred). */
export const ThreadRail = React.memo(function ThreadRail({
  items,
  turns,
  from = 0,
  onLoadTurn,
}: {
  items: ThreadItem[]
  /** The journal's whole turn list, oldest first — see `ThreadState.turns`. */
  turns?: TurnTick[]
  /** Where what is loaded of the thread begins, and how to have a turn before
      that (lib/store/part.ts). */
  from?: number
  onLoadTurn?: (seq: number) => Promise<void>
}) {
  const ticks = React.useMemo(() => buildTicks(turns ?? [], items), [turns, items])
  const coarse = useCoarsePointer()
  const pitch = coarse ? PITCH_COARSE : PITCH
  /* The side the rail rides — see the header: a finger's rail is the right
     edge, clear of the OS back-swipe. The preview opens toward the text. */
  const edge = coarse ? "right" : "left"
  const scrollToMessage = useTranscriptJump()
  const hostRef = React.useRef<HTMLDivElement>(null)
  const stripRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  /* `y` is the tick's centre in the band, `room` how wide a pill may be — both
     read off the DOM when the tick is entered, since the strip scrolls and the
     panel is as wide as the dock made it. */
  const [hover, setHover] = React.useState<{ index: number; y: number; room: number } | null>(null)
  const point = (index: number, tick: HTMLElement) => {
    const host = hostRef.current
    if (!host) return
    const at = tick.getBoundingClientRect()
    const band = host.getBoundingClientRect()
    const room = (host.parentElement?.clientWidth ?? 320) - 40
    setHover({ index, y: at.top + at.height / 2 - band.top, room: Math.max(96, Math.min(352, room)) })
  }
  /* The pill keeps the last turn it named while it shrinks back into the tick. */
  const lastHover = React.useRef(hover)
  const gliding = hover !== null && lastHover.current !== null
  React.useEffect(() => {
    lastHover.current = hover
  })
  /* The scrub in flight. Set on press, wherever the press lands — capture (the
     strip's own setPointerCapture) keeps the moves arriving once the finger or
     cursor travels off the strip, which is the whole trick of a scrubber: the
     detents are under the strip, but the sweep is anywhere the arm wants. */
  const [scrub, setScrub] = React.useState<{
    pointerId: number
    index: number
    haptics: boolean
  } | null>(null)
  /* Live pointer position and tap-vs-scrub bookkeeping, in refs: the rAF loop
     below reads the position between moves, and `moved` has to survive the
     state cycles the scrub itself causes. */
  const scrubYRef = React.useRef(0)
  const startYRef = React.useRef(0)
  const movedRef = React.useRef(false)

  /* Which tick the reader is inside — none, for now. It was read off the
     scroller's `currentAnchorId`, which the primitive sets only from items
     marked `scrollAnchor`, and no transcript row is (thread-view says why), so
     it was always -1 — while subscribing put an IntersectionObserver on every
     row and re-rendered the rail on each crossing. A real reading needs its
     own source (the first visible user row); until then, no active tick. */
  const activeIndex: number = -1

  /* Map a pointer's Y to the tick under it — clamped to the end it has been
     dragged past. The content wrapper is measured rather than the strip so
     the strip's own padding and scroll never enter the arithmetic. Returns
     the index, so a caller can tell a detent crossing from a rest. */
  const selectAt = React.useCallback(
    (pointerId: number, clientY: number, haptics: boolean): number => {
      const content = contentRef.current
      if (!content || ticks.length === 0) return -1
      const contentTop = content.getBoundingClientRect().top
      const ticksHeight = ticks.length * pitch
      const offset = Math.max(0, (content.clientHeight - ticksHeight) / 2)
      const index = Math.max(
        0,
        Math.min(ticks.length - 1, Math.round((clientY - contentTop - offset) / pitch))
      )
      setScrub((prev) =>
        prev && prev.pointerId === pointerId && prev.index === index
          ? prev
          : { pointerId, index, haptics }
      )
      return index
    },
    [pitch, ticks.length]
  )

  /* A held pointer pushing against the strip's ends scrolls the overflow along
     with it, one frame at a time, re-selecting as the marks travel under the
     finger. A rail taller than the composer is exactly the thread that most
     needs scrubbing, and a thumb that runs out of card must still reach the
     start of a long thread. */
  const scrubPointer = scrub?.pointerId ?? null
  React.useEffect(() => {
    if (scrubPointer === null) return
    const strip = stripRef.current
    if (!strip) return
    let raf = 0
    const step = () => {
      const rect = strip.getBoundingClientRect()
      const over =
        scrubYRef.current < rect.top + EDGE_BAND
          ? scrubYRef.current - (rect.top + EDGE_BAND)
          : scrubYRef.current > rect.bottom - EDGE_BAND
            ? scrubYRef.current - (rect.bottom - EDGE_BAND)
            : 0
      if (over !== 0) {
        strip.scrollTop += Math.max(-24, Math.min(24, over * EDGE_SPEED))
        selectAt(scrubPointer, scrubYRef.current, scrub?.haptics ?? false)
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [scrubPointer, scrub?.haptics, selectAt])

  /* A tick whose row is on screen jumps straight there. One with no row yet is
     from before what is loaded, and is loaded first. */
  /* ── The glide ──
     A smooth scroll across a long thread is neither smooth nor a glide: every
     row on the way wakes and is laid out, so thirty thousand pixels arrived as
     a handful of frames over three seconds, and landed short once the rows it
     passed had found their real heights. So a far jump first stands the reader
     a little over half a view from the turn, on the side they came from, and
     glides the rest — the same arrival, a short one, at any distance. Landed,
     the turn's bubble takes it with one ring. */
  const jumpRef = React.useRef(0)
  const release = useFollowRelease()
  const placed = useFollowPlaced()
  /* A turn asked for that is not here yet: its page is on the way, and the jump is
     made when its row is. The newest asked for is the one gone to. */
  const [awaited, setAwaited] = React.useState<number | null>(null)
  const jump = React.useCallback(
    (tick: Tick) => {
      const id = tick.id
      if (!id) {
        const { seq } = tick
        if (!onLoadTurn || seq === null || seq >= from) return
        jumpRef.current++
        release?.()
        setAwaited(seq)
        /* Landed, the effect below has gone there; failed, the row at the top says so. */
        void onLoadTurn(seq).then(() => window.setTimeout(() => setAwaited((now) => (now === seq ? null : now)), 1000))
        return
      }
      setAwaited(null)
      const viewport = hostRef.current?.parentElement?.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')
      const row = () => viewport?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`) ?? null
      const off = () => {
        const el = row()
        if (!el || !viewport) return 0
        const pad = Number.parseFloat(getComputedStyle(viewport).scrollPaddingTop) || 0
        return el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - pad
      }
      const calm =
        window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
        !!viewport?.querySelector('[data-motion="calm"]')
      if (!viewport || calm) {
        scrollToMessage(id, { align: "start", behavior: "auto" })
        return
      }
      /* A newer click takes the transcript; an older jump's checks stand down. */
      const mine = ++jumpRef.current
      const glide = () => scrollToMessage(id, { align: "start", behavior: "smooth" })
      const ring = () =>
        row()
          ?.querySelector('[data-slot="bubble-content"]')
          ?.animate(
            [
              { boxShadow: "0 0 0 0 color-mix(in oklab, var(--ring) 60%, transparent)" },
              { boxShadow: "0 0 0 4px color-mix(in oklab, var(--ring) 45%, transparent)", offset: 0.35 },
              { boxShadow: "0 0 0 8px transparent" },
            ],
            { duration: 720, easing: "cubic-bezier(0.16, 1, 0.3, 1)" }
          )
      /* Rows on the way find their real heights as they are laid out (a panel
         made narrower re-wraps every one), so the landing is checked, and
         glided to again, until the turn is where it was asked to be. */
      const landed = (tries: number) => {
        let done = false
        const check = () => {
          if (done || mine !== jumpRef.current) return
          done = true
          viewport.removeEventListener("scrollend", check)
          /* Asked of the scroller itself rather than measured: where "at the
             turn" is (its padding, the row's own bleed) is the scroller's to
             say. An instant jump that moves is how far short the glide fell. */
          const before = viewport.scrollTop
          scrollToMessage(id, { align: "start", behavior: "auto" })
          if (Math.abs(viewport.scrollTop - before) > 6 && tries > 0) {
            viewport.scrollTop = before
            placed?.()
            glide()
            landed(tries - 1)
          } else ring()
        }
        /* Two frames on: the step back above ends a scroll of its own. */
        requestAnimationFrame(() => requestAnimationFrame(() => !done && viewport.addEventListener("scrollend", check)))
        /* No scroll, no `scrollend`: the turn was already there. */
        window.setTimeout(check, 1100)
      }
      const lead = viewport.clientHeight * 0.6
      const delta = off()
      if (Math.abs(delta) <= lead * 2) {
        glide()
        landed(3)
        return
      }
      /* Far: let go of the tail, stand a little over half a view short of the
         turn on the side the reader came from, and glide the rest. */
      release?.()
      viewport.scrollTop += delta - Math.sign(delta) * lead
      placed?.()
      /* The rows now in view are being woken and laid out, and a glide started
         under that is two frames of it. It starts once two frames in a row
         have come on time, or after half a second, whichever is first. */
      const since = performance.now()
      let last = since
      let onTime = 0
      const whenCalm = (now: number) => {
        if (mine !== jumpRef.current) return
        onTime = now - last < 34 ? onTime + 1 : 0
        last = now
        if (onTime < 2 && now - since < 500) return void requestAnimationFrame(whenCalm)
        glide()
        landed(3)
      }
      requestAnimationFrame(whenCalm)
    },
    [scrollToMessage, release, placed, onLoadTurn, from]
  )
  const arrived = awaited === null ? undefined : ticks.find((tick) => tick.seq === awaited && tick.id)
  React.useEffect(() => {
    if (arrived) jump(arrived)
  }, [arrived, jump])

  // One tick is not a timeline, it is a dot. Two is the first thread you could
  // actually be lost in.
  if (ticks.length < 2) return null

  /* One selection: a scrub outranks the hover it displaced. The preview is
     the native popover, anchored to the rail band — the Positioner flips and
     shifts it off the window edges itself, so no half of the message can end
     up under the window whatever the tick. Controlled open, not hover-driven:
     selection here is a hold-drag-scrub as much as a cursor, and the popover
     follows whichever tick is selected. */
  const sel = scrub ?? hover
  /* A finger gets the card: it covers the rail it is scrubbing, and the card
     stands clear of it with the answer's excerpt. A cursor and the keyboard get
     the tick itself, grown into a pill. */
  const preview = coarse && sel ? ticks[sel.index] : null
  const named = coarse ? null : hover
  const shown = named ?? (coarse ? null : lastHover.current)
  const pillTick = shown ? ticks[shown.index] : null

  return (
    <Panel open={preview !== null} triggerId="turn-rail-anchor">
      <div
        ref={hostRef}
        aria-label="Turns"
        /* Absolute against the transcript's left edge, centred in it: the rail
           adds no size to the view and rides above the scroll without scrolling
           with it. The height is bounded (a fraction of the view, capped) so a
           long thread still fits and the strip's own overflow travel has a
           track to work. `pointer-events-none` keeps the band from eating
           transcript taps — only the strip itself takes the pointer. */
        className={cn(
          "pointer-events-none absolute top-1/2 z-20 flex h-[min(70%,28rem)] -translate-y-1/2 flex-col",
          edge === "right" ? "right-0 w-7" : "left-0 w-6"
        )}
      >
        {/* The popover's anchor — the Positioner measures this element's rect
            to place the card, and needs real DOM to anchor to (a controlled
            `open` alone gives it none). It is an invisible overlay on the
            band: it supplies the geometry and nothing else, so the scrub's
            own pointer capture on the strip stays untouched and a tap still
            reaches the tick beneath. */}
        <PanelTrigger
          id="turn-rail-anchor"
          nativeButton={false}
          render={
            <span aria-hidden className="pointer-events-none absolute inset-0" />
          }
        />
        {/* The tick under the pointer or the focus, grown into a pill with the
            turn's first words (index.css, "The turn rail's pill"). Decorative:
            the tick's own label names the turn for a screen reader. */}
        {!coarse && shown && pillTick && (
          <span
            aria-hidden
            data-on={named ? "" : undefined}
            data-glide={gliding ? "" : undefined}
            className="turn-pill"
            style={{ top: shown.y, "--pill-room": `${shown.room}px`, "--tick-w": `${restWidth(pillTick.text)}px` } as React.CSSProperties}
          >
            <span dir={dominantTextDir(pillTick.text)}>
              <span className="shrink-0 font-medium tabular-nums text-muted-foreground">{pillTick.n}</span>
              <span className="min-w-0 truncate font-medium">{firstWords(pillTick.text) || "no text"}</span>
            </span>
          </span>
        )}
      <div
        ref={stripRef}
        onScroll={() => setHover(null)}
        /* no-scrollbar (shadcn/tailwind.css), not scrollbar-thin: a scrollbar
           beside a row of hairlines is wider than the thing it scrolls.
           touch-none: the touch drag IS the scrub — without it the browser
           claims the same gesture for scrolling and the scrub dies in
           pointercancel before the finger has selected anything. Overflow
           past the card is travelled by holding into the strip's ends, not
           by flicking it. */
        className={cn(
          "no-scrollbar pointer-events-auto h-full min-h-0 w-full touch-none overflow-y-auto py-2 transition-[opacity,background-color] duration-150",
          edge === "right" ? "rounded-l-xl" : "rounded-r-xl",
          /* Idle the strip is quiet — dimmed with no chrome. A held scrub
             lights it to full opacity over a pill of card background, so the
             finger has a visible track to drag on. */
          scrub !== null
            ? "bg-background opacity-100 ring-1 ring-foreground/10"
            : "bg-transparent opacity-60 hover:opacity-100"
        )}
        onPointerLeave={() => setHover(null)}
        onPointerDown={(event) => {
          /* One scrub at a time: a second finger arriving mid-scrub is not a
             new intent, it is the same thumb misfiring. */
          if (scrub !== null) return
          event.currentTarget.setPointerCapture(event.pointerId)
          movedRef.current = false
          startYRef.current = event.clientY
          scrubYRef.current = event.clientY
          /* A cursor's pill stays on the tick it is pressing; a finger's press
             hands the naming over to the card. */
          if (coarse) setHover(null)
          selectAt(event.pointerId, event.clientY, event.pointerType !== "mouse")
        }}
        onPointerMove={(event) => {
          if (scrub?.pointerId !== event.pointerId) return
          scrubYRef.current = event.clientY
          if (Math.abs(event.clientY - startYRef.current) > SCRUB_SLOP) movedRef.current = true
          const was = scrub.index
          const now = selectAt(event.pointerId, event.clientY, scrub.haptics)
          /* One pulse per detent — the card names the turn, the buzz says you
             crossed into it. Vibrate is not everywhere (iOS), and its absence
             is not an error. */
          if (now !== was && scrub.haptics) navigator.vibrate?.(8)
          /* A held cursor dragged along the rail walks the pill with it. */
          const under = !coarse && now !== was ? contentRef.current?.children[now] : null
          if (under instanceof HTMLElement) point(now, under)
        }}
        onPointerUp={(event) => {
          if (scrub?.pointerId !== event.pointerId) return
          const { index } = scrub
          setScrub(null)
          /* Release commits — a tap and a scrub end the same way, at the mark
             under the pointer. A tap may then also raise a click on the tick
             (browsers disagree about where a captured click lands), which is
             the same jump twice and so invisible; a scrub's click is stopped
             by `movedRef` in the button. */
          const tick = ticks[index]
          if (tick) jump(tick)
        }}
        onPointerCancel={() => setScrub(null)}
        onLostPointerCapture={() => setScrub(null)}
      >
        <div ref={contentRef} className="flex h-full w-full flex-col items-stretch justify-center">
          {ticks.map((tick, index) => {
            const active = index === activeIndex
            const selected = index === sel?.index
            const waited = tick.seq !== null && tick.seq === awaited
            return (
              <button
                key={tick.seq ?? tick.id ?? `n${tick.n}`}
                type="button"
                aria-label={`Jump to turn ${tick.n}: ${firstWords(tick.text) || "no text"}`}
                aria-current={active || undefined}
                aria-busy={waited || undefined}
                className={cn(
                  "group/tick flex w-full items-center px-1.5 outline-none",
                  edge === "right" ? "justify-end" : "justify-start"
                )}
                style={{ height: pitch }}
                onPointerEnter={(event) => point(index, event.currentTarget)}
                /* The keyboard's hover: only a focus the reader can see, so a
                   click's own focus does not leave a pill standing. */
                onFocus={(event) => {
                  if (event.currentTarget.matches(":focus-visible")) point(index, event.currentTarget)
                }}
                onBlur={() => setHover((current) => (current?.index === index ? null : current))}
                onClick={(event) => {
                  /* detail 0 is a keyboard activation, which has no pointer
                     behind it and always jumps. A pointer click after a
                     scrub was already committed on release — and browsers
                     disagree about which element a captured click lands on,
                     so this guard, not geography, is what keeps the jump
                     single. */
                  if (event.detail > 0 && movedRef.current) return
                  jump(tick)
                }}
              >
                <span
                  className={cn(
                    "h-0.5 rounded-full transition-[width,background-color] duration-150",
                    waited && "animate-pulse",
                    active || waited
                      ? "bg-primary"
                      : selected
                        ? "bg-foreground"
                        : "bg-muted-foreground/40 group-hover/tick:bg-foreground/70"
                  )}
                  style={{ width: active || selected || waited ? 14 : restWidth(tick.text) }}
                />
              </button>
            )
          })}
        </div>
      </div>
      </div>
      {/* The native popover, anchored to the rail band: its Positioner flips
          the side and shifts the card off the window edges, so no half of the
          message can end up under the window whatever the tick — above the
          keyboard, beside the rail, in one line of props instead of a
          measurement loop. `modal={false}` and pointer events off: it is a
          readout, not a dialog — the scrub's own capture owns the pointer and
          a tap must still reach the tick beneath. Content swaps as the
          selection walks the detents; the positioner tracks the band. */}
      <PanelContent layout="card"
        side={edge === "right" ? "left" : "right"}
        align="center"
        sideOffset={coarse ? 16 : 8}
        className="pointer-events-none w-64 max-w-[calc(var(--float-w)-4rem)] gap-1 p-3 text-sm"
      >
        {preview && (
          <>
            {/* `dir="auto"` per paragraph, the same bargain the bubbles make
                (thread-items): the card quotes what was typed, so an Arabic turn
                has to read right-to-left here as it does in the transcript — and
                the two halves are decided separately, since a question in one
                script is routinely answered in the other. The ordinal is its
                own row above both, so it votes on neither. */}
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground tabular-nums">
              <span>
                Turn {preview.n} of {ticks.length}
              </span>
              {preview.id === null && <span className="font-normal">loads on jump</span>}
            </div>
            <p dir={dominantTextDir(preview.text)} className="line-clamp-3 font-medium text-foreground">
              {preview.text.trim() || <span className="italic text-muted-foreground">no text</span>}
            </p>
            {preview.reply.trim() && (
              <p dir={dominantTextDir(preview.reply)} className="line-clamp-3 border-s-2 border-border ps-2 text-muted-foreground">
                {preview.reply}
              </p>
            )}
          </>
        )}
      </PanelContent>
    </Panel>
  )
})
