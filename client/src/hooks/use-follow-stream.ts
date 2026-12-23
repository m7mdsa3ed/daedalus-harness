/* ── Follow the stream ──
   Stick the transcript to its newest content while an agent is writing.

   The scroller primitive has an `autoScroll` of its own, and it is deliberately
   **not** handed to it where this hook owns the pin. Its follow state is a
   *mode* that its own scroll handler sets back to `following-bottom` on any
   scroll that is not at the bottom — undoing the `free-scrolling` its wheel
   handler had just set — and its content observer then calls `scrollToEnd` on
   every streamed token. Two pins over one viewport was the "keeps scrolling
   down while I scroll up" glitch; this hook is the only one now. The primitive
   still measures the viewport for its fades and its `scrollToMessage`, neither
   of which needs `autoScroll`.

   So the pin is ours. Two rules, and each has a twist that cost a bug:

   • **Only a gesture unpins, and an upward one always does.** A scroll event is
     trusted to mean "the user left" only when it lands within `INTENT_MS` of a
     wheel/touch/pointer/nav-key on the viewport. Everything else that moves
     scrollTop — our own corrections, for the tail and for a row above that found
     its height (lib/scroll-anchor.ts), a layout settling — is ignored. And an upward
     gesture unpins even while the viewport is still inside `EDGE_PX` of the
     tail: a turn's content grows every frame, so the reader's first wheel tick
     at the bottom lands inside the edge, and checking the edge first re-pinned
     them on every event — the growth then pulled them back down each frame,
     which is the "keeps scrolling down" glitch (`lib/follow-pin.ts`).
   • **Reaching the bottom always re-pins**, gesture or not, so scrolling back
     down by any means resumes following with nothing else to press.

   Growth is watched with a ResizeObserver on the content element rather than a
   MutationObserver: a streamed token, an image resolving and a pane opening all
   change the same one number, and the observer that reports it is the cheap one. */
import * as React from "react"
import { useReducedMotion } from "motion/react"

import { nextPinned } from "@/lib/follow-pin"
import { scrollAnchor } from "@/lib/scroll-anchor"

/** Distance from the end that still counts as "at the bottom". Generous on
 *  purpose: sub-pixel layout and a settling row must not read as leaving. */
const EDGE_PX = 48

/** How long after a gesture a scroll event is still that gesture's. */
const INTENT_MS = 500

/** A held page is let go by then whatever became of the row. */
const HOLD_MS = 1500

/** An answer adds a line at a time, and up to this much of it is glided to. More at
 *  once is a page arriving, not a line, and is gone to. */
const GLIDE_PX = 160
/** How hard the page is drawn to its end (1/s): a line is up in about 250ms, and a
 *  fast stream runs into one even movement a few pixels behind it. */
const GLIDE_RATE = 16
/** After a send the page goes straight to its end: the message is in flight to the
 *  place it will have there (lib/morph.ts). */
const SENT_MS = 900

const NAV_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "End",
  "Home",
  "PageDown",
  "PageUp",
  " ",
])

export interface FollowStream {
  /** Attach to the scroller's viewport (the element that actually scrolls). */
  viewportRef: (el: HTMLDivElement | null) => void
  /** Attach to the scroller's content (the element that grows). */
  contentRef: (el: HTMLDivElement | null) => void
  /** The viewport itself, once it is mounted — the scroll root anything else
      measuring against this scroller has to name (an IntersectionObserver over
      the transcript is not measuring the window). Held in state, so a consumer
      that depends on it re-runs when it appears. */
  viewport: HTMLDivElement | null
  /** True while the newest content is being kept in view. */
  pinned: boolean
  /** Jump to the end and resume following. */
  follow: () => void
  /** Stop following without moving: for a change that grows the content above
      the reader (older history paged in), which must not drag them to the end. */
  release: () => void
  /** Stop following and keep the page where it is while a row the reader pressed
      opens or closes: what was pressed stays under the pointer. Until `settle`,
      a gesture, or `HOLD_MS`. */
  hold: () => void
  /** The row has landed. Follow again if the end is in view: a row that was opened
      and closed again leaves the reader where they were. */
  settle: () => void
  /** A smooth scroll is on its way to somewhere. Until it lands the page is the
      browser's to keep still: a correction of ours would cut it short. */
  glide: () => void
  /** Somebody has just put the page where it is to be. Said at once: by the time
      the scroll is heard of, the rows it came to may have changed their size. */
  placed: () => void
}

/** `live`: something is being written, and the page may glide after it. */
export function useFollowStream(enabled: boolean, live = false): FollowStream {
  const [viewport, setViewport] = React.useState<HTMLDivElement | null>(null)
  const [content, setContent] = React.useState<HTMLDivElement | null>(null)
  const [pinned, setPinned] = React.useState(true)
  /* The ref is what the observers read — they fire far more often than React
     renders, and a stale closure would follow a thread the user has left. */
  const pinnedRef = React.useRef(true)
  const intentAtRef = React.useRef(0)
  const lastTopRef = React.useRef(0)
  const draggingRef = React.useRef(false)
  const holdRef = React.useRef<number | undefined>(undefined)
  const glideRef = React.useRef<(() => void) | null>(null)

  /* What keeps the page still under the reader when it is not at its end. */
  const anchor = React.useMemo(() => (viewport && content ? scrollAnchor(viewport, content) : null), [viewport, content])

  const pin = React.useCallback((next: boolean) => {
    if (pinnedRef.current === next) return
    pinnedRef.current = next
    if (!next) anchor?.take()
    setPinned(next)
  }, [anchor])

  /* The page on its way to its end, a line behind. */
  const reduced = useReducedMotion()
  const chaseRef = React.useRef(0)
  const liveRef = React.useRef(live)
  liveRef.current = live && !reduced
  const directRef = React.useRef(0)
  const enabledRef = React.useRef(enabled)
  enabledRef.current = enabled

  const stick = React.useCallback((el: HTMLElement) => {
    const target = el.scrollHeight - el.clientHeight
    if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target
  }, [])

  /* A spring with no bounce, kept going from line to line: the next one arriving
     changes where it is headed and not how fast it is moving. Its own position,
     because `scrollTop` is rounded to the pixels of the screen. */
  const chase = React.useCallback((el: HTMLElement) => {
    if (chaseRef.current) return
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop
    if (!liveRef.current || gap > GLIDE_PX || gap <= 1 || performance.now() < directRef.current) return stick(el)
    let at = el.scrollTop
    let speed = 0
    let last = performance.now()
    const step = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000))
      last = now
      const end = el.scrollHeight - el.clientHeight
      const off = at - end
      if (!pinnedRef.current || holdRef.current !== undefined || off >= -0.5 || off < -GLIDE_PX) {
        chaseRef.current = 0
        if (pinnedRef.current && holdRef.current === undefined) stick(el)
        return
      }
      const b = speed + GLIDE_RATE * off
      const fade = Math.exp(-GLIDE_RATE * dt)
      at = end + (off + b * dt) * fade
      speed = (speed - GLIDE_RATE * b * dt) * fade
      el.scrollTop = at
      chaseRef.current = requestAnimationFrame(step)
    }
    chaseRef.current = requestAnimationFrame(step)
  }, [stick])
  React.useEffect(() => () => cancelAnimationFrame(chaseRef.current), [])

  /* While a row grows by its own hand nothing else may move the page: not the
     pin, which a scroll landing near the end would take back, and not the anchor,
     which may be something under the row. */
  const letGo = React.useCallback(() => {
    if (holdRef.current === undefined) return
    window.clearTimeout(holdRef.current)
    holdRef.current = undefined
    // What was under the row has moved, and is where it belongs now.
    anchor?.take()
  }, [anchor])
  React.useEffect(() => letGo, [letGo])

  /* Gestures and scrolls. Bound for the life of the viewport, not gated on
     `enabled`: the pin has to stay honest while following is off, or turning it
     back on would resume from a position nobody is looking at. */
  React.useEffect(() => {
    if (!viewport) return
    const intent = () => {
      intentAtRef.current = Date.now()
      letGo()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (NAV_KEYS.has(event.key)) intent()
    }
    /* A scrollbar drag moves the viewport with no wheel and no touch, so it has
       to count — but a press *inside* the transcript is someone opening a tool
       step, and the reflow that follows must not read as leaving. The vertical
       scrollbar is the strip past `clientWidth` (the viewport reserves a stable
       gutter), which separates the two exactly. A drag can outlast INTENT_MS and
       the thumb is captured by the window, so the drag's own move events are
       listened to until it lifts. */
    const passive = { passive: true } as const
    const onDrag = () => intent()
    const onPointerUp = () => {
      draggingRef.current = false
      window.removeEventListener("pointermove", onDrag)
      window.removeEventListener("pointerup", onPointerUp)
    }
    const onPointerDown = (event: PointerEvent) => {
      const x = event.clientX - viewport.getBoundingClientRect().left
      if (x >= viewport.clientWidth && !draggingRef.current) {
        draggingRef.current = true
        intent()
        window.addEventListener("pointermove", onDrag, passive)
        window.addEventListener("pointerup", onPointerUp, passive)
      }
    }
    const onScroll = () => {
      const top = viewport.scrollTop
      const movedUp = top < lastTopRef.current - 0.5
      lastTopRef.current = top
      if (holdRef.current !== undefined) return
      const gesturing = Date.now() - intentAtRef.current < INTENT_MS
      /* The page may have changed in the frame of this very scroll. */
      if (glideRef.current) anchor?.take()
      else if (!pinnedRef.current || !enabledRef.current) anchor?.keep(gesturing)
      lastTopRef.current = viewport.scrollTop
      const verdict = {
        /* On the way there is there, unless it is the reader going the other way. */
        atBottom:
          (chaseRef.current !== 0 && !movedUp) ||
          viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= EDGE_PX,
        movedUp,
        gesturing,
      }
      pin(nextPinned(pinnedRef.current, verdict))
    }
    lastTopRef.current = viewport.scrollTop
    viewport.addEventListener("wheel", intent, passive)
    viewport.addEventListener("touchmove", intent, passive)
    viewport.addEventListener("pointerdown", onPointerDown, passive)
    viewport.addEventListener("keydown", onKeyDown)
    viewport.addEventListener("scroll", onScroll, passive)
    return () => {
      draggingRef.current = false
      window.removeEventListener("pointermove", onDrag)
      window.removeEventListener("pointerup", onPointerUp)
      viewport.removeEventListener("wheel", intent)
      viewport.removeEventListener("touchmove", intent)
      viewport.removeEventListener("pointerdown", onPointerDown)
      viewport.removeEventListener("keydown", onKeyDown)
      viewport.removeEventListener("scroll", onScroll)
    }
  }, [anchor, letGo, pin, viewport])

  /* Growth. One correction per frame, made *inside* the observer callback and
     not on a frame of its own.

     A ResizeObserver callback runs after layout and before paint, so sticking
     there is painted in the same frame the content grew in. Deferring it by one
     rAF — which is what "one coalesced write per frame" used to mean — painted
     the new lines first and only scrolled to them on the next frame, so the
     viewport showed a frame of new content under a parked `scrollTop` and then
     snapped. A slow trickle hides that; a fast stream adding whole lines per
     frame shows every one of them as a stutter, at its worst in the capped
     thought box, where the box is short and each frame's growth is most of it.

     The observer already batches a frame's resizes into one callback, so the
     write is still one per frame — and reading `scrollHeight`/`clientHeight`
     after layout does not force a reflow, which is what the old rAF was there
     to avoid.

     The content is observed by its border box, not the default content box:
     its bottom padding is the docked composer's reserve (`--composer-dock-h`),
     and a composer that grows — a shelf row arriving, the box taking a second
     line — grows only that padding. Content-box observation never heard it, so
     a pinned tail was left under the composer by exactly the growth. */
  React.useEffect(() => {
    if (!viewport || !content || !anchor) return
    /* The browser's own would answer the same change a second time. Only a smooth
       scroll is left to it: that is on its way somewhere, and would be cut short
       by a correction of ours (index.css). */
    viewport.style.setProperty("overflow-anchor", "none")
    const correct = () => {
      if (holdRef.current !== undefined) return
      if (pinnedRef.current && enabled) return chase(viewport)
      if (glideRef.current || viewport.hasAttribute("data-autoscrolling")) anchor.take()
      else anchor.keep()
    }
    const observer = new ResizeObserver(correct)
    observer.observe(content, { box: "border-box" })
    observer.observe(viewport)
    correct()
    return () => observer.disconnect()
  }, [anchor, chase, content, enabled, viewport])

  /* Turning the switch on is an instruction, not a preference: it means "take
     me to the end", which is the case the primitive alone cannot serve. */
  React.useEffect(() => {
    if (enabled) pin(true)
  }, [enabled, pin])

  const follow = React.useCallback(() => {
    pin(true)
    directRef.current = performance.now() + SENT_MS
    if (viewport) stick(viewport)
  }, [pin, stick, viewport])

  const release = React.useCallback(() => pin(false), [pin])
  const hold = React.useCallback(() => {
    pin(false)
    window.clearTimeout(holdRef.current)
    holdRef.current = window.setTimeout(letGo, HOLD_MS)
  }, [letGo, pin])
  const settle = React.useCallback(() => {
    letGo()
    if (viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= EDGE_PX) pin(true)
  }, [letGo, pin, viewport])

  const glide = React.useCallback(() => {
    if (!viewport) return
    glideRef.current?.()
    const landed = () => {
      window.clearTimeout(timer)
      viewport.removeEventListener("scrollend", landed)
      if (glideRef.current !== landed) return
      glideRef.current = null
      viewport.style.setProperty("overflow-anchor", "none")
      anchor?.take()
    }
    const timer = window.setTimeout(landed, HOLD_MS)
    glideRef.current = landed
    viewport.style.setProperty("overflow-anchor", "auto")
    viewport.addEventListener("scrollend", landed)
  }, [anchor, viewport])
  React.useEffect(() => () => glideRef.current?.(), [glide])
  const placed = React.useCallback(() => anchor?.take(), [anchor])

  return { viewportRef: setViewport, contentRef: setContent, viewport, pinned, follow, release, hold, settle, glide, placed }
}
