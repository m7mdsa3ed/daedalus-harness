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
     scrollTop — our own correction, the browser's scroll anchoring when a row
     above resolves its height, a layout settling — is ignored. And an upward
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

import { nextPinned } from "@/lib/follow-pin"

/** Distance from the end that still counts as "at the bottom". Generous on
 *  purpose: sub-pixel layout and a settling row must not read as leaving. */
const EDGE_PX = 48

/** How long after a gesture a scroll event is still that gesture's. */
const INTENT_MS = 500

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
}

export function useFollowStream(enabled: boolean): FollowStream {
  const [viewport, setViewport] = React.useState<HTMLDivElement | null>(null)
  const [content, setContent] = React.useState<HTMLDivElement | null>(null)
  const [pinned, setPinned] = React.useState(true)
  /* The ref is what the observers read — they fire far more often than React
     renders, and a stale closure would follow a thread the user has left. */
  const pinnedRef = React.useRef(true)
  const intentAtRef = React.useRef(0)
  const lastTopRef = React.useRef(0)
  const draggingRef = React.useRef(false)

  const pin = React.useCallback((next: boolean) => {
    if (pinnedRef.current === next) return
    pinnedRef.current = next
    setPinned(next)
  }, [])

  const stick = React.useCallback((el: HTMLElement) => {
    const target = el.scrollHeight - el.clientHeight
    if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target
  }, [])

  /* Gestures and scrolls. Bound for the life of the viewport, not gated on
     `enabled`: the pin has to stay honest while following is off, or turning it
     back on would resume from a position nobody is looking at. */
  React.useEffect(() => {
    if (!viewport) return
    const intent = () => {
      intentAtRef.current = Date.now()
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
      const verdict = {
        atBottom: viewport.scrollHeight - top - viewport.clientHeight <= EDGE_PX,
        movedUp,
        gesturing: Date.now() - intentAtRef.current < INTENT_MS,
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
  }, [pin, viewport])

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
    if (!enabled || !viewport || !content) return
    const correct = () => {
      if (pinnedRef.current) stick(viewport)
    }
    const observer = new ResizeObserver(correct)
    observer.observe(content, { box: "border-box" })
    observer.observe(viewport)
    correct()
    return () => observer.disconnect()
  }, [content, enabled, stick, viewport])

  /* Turning the switch on is an instruction, not a preference: it means "take
     me to the end", which is the case the primitive alone cannot serve. */
  React.useEffect(() => {
    if (enabled) pin(true)
  }, [enabled, pin])

  const follow = React.useCallback(() => {
    pin(true)
    if (viewport) stick(viewport)
  }, [pin, stick, viewport])

  const release = React.useCallback(() => pin(false), [pin])

  return { viewportRef: setViewport, contentRef: setContent, viewport, pinned, follow, release }
}
