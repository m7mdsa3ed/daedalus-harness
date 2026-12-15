/* ── The pull-to-refresh gesture, without a face ──
   `components/pull-to-refresh.tsx` draws it; this is the part that reads
   touches, moves the box being pulled and decides when to refresh. Kept apart
   so a surface with its own idea of an indicator can take the gesture alone.

   One state machine per mount, in the effect's closure (a touchmove handler
   reads the newest value, not the one its render closed over):

     idle ──touchstart──▶ tracking ──moved down──▶ pulling ──lift, armed──▶ refreshing ──done──▶ idle
                             │                        │
                             └─sideways / up─▶ idle   └─lift unarmed, cancel, scroll─▶ idle

   - **Release to refresh.** Crossing `PULL_TRIGGER` *arms* the pull (one
     haptic tick); the refresh starts when the finger lifts. Pulling back under
     the line disarms it, so a pull can be taken back — and one gesture can
     never refresh twice, which firing mid-drag allowed.
   - **One finger** engages only when the touch began in a box whose every
     scrolling ancestor is already at its top, so it is never a scroll the
     reader meant. Its moves stay passive (the browser has usually begun an
     overscroll by then, and cancelling it is not ours), so if the box starts
     scrolling under the finger the pull is abandoned rather than drawn on top.
   - **Two fingers** is for a box too long to scroll to the top of — a long
     transcript. Spreading or pinching hands the gesture back to the browser's
     zoom, and so does a move the browser has already claimed (`cancelable`
     false): it only ever takes a drag nothing else wanted.
   - A `touchcancel` is the system taking the touch away, never a release.
   - A refresh is shown for at least `MIN_REFRESH_MS`, so a cached answer does
     not flash the indicator for one frame. */
import * as React from "react"
import { useCoarsePointer } from "@/hooks/use-device"
import { safeAreaState } from "@/lib/safe-area-inset"
import { CONTENT_OVERLAP } from "@/lib/workspace/panel-overlap"

/** How far the fingers travel before a pull starts (px). Below it a tap or a
    short drag is still just a tap or a short drag. */
const SLOP = 8
/** A two-finger drag whose spread changes by more than this is a pinch. */
const PINCH = 24
/** UIScrollView's rubber-band constant: the overscroll drawn for a finger
    travel `x` over a box `d` tall is `(1 - 1 / (x * C / d + 1)) * d`. */
const RUBBER_BAND = 0.55
/* The two distances below are **gaps the reader can see**, not translate px:
   the box travels its own hidden top (frame.hidden) and then this much, so a
   panel under the floating header opens exactly what is asked for instead of
   40px less. Their values are unchanged, because the finger travel to reach one
   is the rubber band's and not this number's — keeping the values keeps the
   effort a thumb spends exactly where it was and only makes the gap honest. */
/** Gap at which the pull is armed. */
export const PULL_TRIGGER = 88
/** The gap the box stays pulled open by while refreshing. */
export const PULL_REST = 60
/** The settle back to rest or to closed. */
export const PULL_SETTLE_MS = 350
/** The shortest a refresh is drawn for. */
const MIN_REFRESH_MS = 500
const SETTLE = `transform ${PULL_SETTLE_MS}ms cubic-bezier(0.25, 1, 0.5, 1)`

/* Surfaces that own a drag of their own, or are not the page: a menu, a field
   being typed in, the canvases that pan (a terminal, an editor, a graph, a
   map), and the phone's tab strip, whose downward drag opens the tab overview
   (`workspace/tab-overview.tsx`) — the two used to fire together.
   `data-no-pull-refresh` is the opt-out for anything else. Dialogs are
   `OVERLAY`, below. */
const EXCLUDED = [
  "[data-no-pull-refresh]",
  "[role=menu]",
  "[role=listbox]",
  "input",
  "textarea",
  "select",
  "[contenteditable]:not([contenteditable=false])",
  ".xterm",
  ".monaco-editor",
  ".react-flow",
  "canvas",
  ".dv-tabs-and-actions-container",
].join(",")

/* An overlay is not the page and its drag is usually its own dismissal — with
   one exception: the phone's sidebar is a sheet, and its thread list is the
   list a reader most expects to pull. */
const OVERLAY = "[role=dialog],[role=alertdialog]"
const SIDEBAR_SHEET = '[data-slot="sidebar"][data-mobile="true"]'

const rubberBand = (x: number, d: number) => (1 - 1 / ((x * RUBBER_BAND) / d + 1)) * d

/** Where the indicator may be drawn: the visible top edge of the box being
    pulled and the column it is centred in, in viewport px. */
export type PullFrame = { top: number; left: number; width: number }

export type PullView = {
  /** Drawn distance the box is pulled, px. */
  offset: number
  /** 0..1 towards the trigger; 1 while armed or refreshing. */
  progress: number
  refreshing: boolean
  /** The offset is easing (a release), not following a finger. */
  settling: boolean
  frame: PullFrame | null
}

export type PullOptions = {
  onRefresh: () => Promise<void>
  /** Called when `onRefresh` rejects. */
  onError?: (error: unknown) => void
  /** The box the gesture is listened for in, and the box it moves. Omitted,
      the whole document listens and the nearest scroller is moved. */
  scope?: HTMLElement | null
  fingers?: 1 | 2
  enabled?: boolean
}

function excluded(target: Element): boolean {
  if (target.closest(EXCLUDED)) return true
  const overlay = target.closest(OVERLAY)
  return !!overlay && !overlay.matches(SIDEBAR_SHEET)
}

/** The nearest scroller around `target` (null when there is none), or
    undefined when something on the way up is scrolled — a list at its top
    inside a page scrolled halfway down is not "at the top". */
function scrollerAtTop(target: Element): HTMLElement | null | undefined {
  let scroller: HTMLElement | null = null
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollTop > 0) return undefined
    if (!scroller && node instanceof HTMLElement && node !== document.body && node !== document.documentElement) {
      const overflow = getComputedStyle(node).overflowY
      if (overflow === "auto" || overflow === "scroll") scroller = node
    }
  }
  return scroller
}

/* ── Edge to edge ──
   The shell draws behind the status bar (`viewport-fit=cover`) and a scroller
   under the floating header starts *behind* it and the tab band in it, so the
   box's own top is not where the reader can see. The visible top is the
   measured overlap the panel already publishes (`--dock-content-overlap`,
   lib/workspace/panel-overlap.ts — inherited down to every scroller in the
   panel), and never above the safe-area inset; sideways, a landscape notch
   narrows the column. With no box at all, the header's bottom edge.

   **The distance the pull opens is the *visible* one, so the chrome is
   subtracted everywhere it is measured.** `hidden` is how much of the box's own
   top the reader cannot see: a transcript's box starts at the panel's top and
   the header and tab band cover its first 40px, so a 60px translate opened a
   gap the eye read as 20px, and the indicator — placed from the visible top —
   was drawn on the first line of the transcript at rest. The box therefore
   travels `hidden + gap`, while `offset`, `progress`, the trigger and the rest
   are all gaps. */
function frameFor(node: HTMLElement | null): { frame: PullFrame; hidden: number } {
  const safe = safeAreaState()
  const right = window.innerWidth - safe.right
  if (!node) {
    const header = document.querySelector<HTMLElement>("[data-app-header]")
    const top = Math.max(header?.getBoundingClientRect().bottom ?? 0, safe.top)
    return { frame: { top, left: safe.left, width: right - safe.left }, hidden: 0 }
  }
  const rect = node.getBoundingClientRect()
  const overlap = parseFloat(getComputedStyle(node).getPropertyValue(CONTENT_OVERLAP)) || 0
  const left = Math.max(rect.left, safe.left)
  const top = Math.max(rect.top + overlap, safe.top)
  return {
    frame: { top, left, width: Math.max(0, Math.min(rect.right, right) - left) },
    hidden: Math.max(0, top - rect.top),
  }
}

type Point = { x: number; y: number }
const centroid = (touches: TouchList): Point => {
  let x = 0
  let y = 0
  for (const touch of Array.from(touches)) {
    x += touch.clientX
    y += touch.clientY
  }
  return { x: x / touches.length, y: y / touches.length }
}
const spread = (touches: TouchList) =>
  touches.length < 2
    ? 0
    : Math.hypot(touches[0]!.clientX - touches[1]!.clientX, touches[0]!.clientY - touches[1]!.clientY)

const delay = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

const IDLE: PullView = { offset: 0, progress: 0, refreshing: false, settling: false, frame: null }

type Phase = "idle" | "tracking" | "pulling" | "refreshing"

/** The box a gesture moves, and its own inline styles to hand back. */
type Moved = { node: HTMLElement; transform: string; transition: string }

export function usePullToRefresh({ onRefresh, onError, scope, fingers = 1, enabled = true }: PullOptions): PullView {
  const coarse = useCoarsePointer()
  const [view, setView] = React.useState<PullView>(IDLE)
  const callbacks = React.useRef({ onRefresh, onError })
  callbacks.current = { onRefresh, onError }
  /* A scoped gesture waits for its box; an unscoped one is the document's. */
  const root: Document | HTMLElement | null = scope === undefined ? document : scope
  const active = coarse && enabled && !!root

  React.useEffect(() => {
    if (!active || !root) return
    let phase: Phase = "idle"
    let disposed = false
    let start: Point | null = null
    let startSpread = 0
    let armed = false
    /** The gap the reader can see, px — what every distance here means. */
    let drawn = 0
    /** How much of the moved box's own top the chrome covers; the box travels
        `hidden + drawn` so the gap it opens is `drawn`. */
    let hidden = 0
    let frame: PullFrame | null = null
    let moved: Moved | null = null
    /** A settled box whose styles are still to be handed back. */
    let restoring: { moved: Moved; timer: number } | null = null

    const publish = (settling: boolean) => {
      if (disposed) return
      const refreshing = phase === "refreshing"
      setView({
        offset: drawn,
        progress: refreshing ? 1 : Math.min(1, drawn / PULL_TRIGGER),
        refreshing,
        settling,
        frame,
      })
    }

    const paint = (next: number, animate: boolean) => {
      drawn = next
      publish(animate)
      if (!moved) return
      const travel = next > 0 ? hidden + next : 0
      moved.node.style.transition = animate ? SETTLE : "none"
      moved.node.style.transform = travel > 0 ? `translateY(${travel}px)` : moved.transform
    }

    const restore = (m: Moved) => {
      m.node.style.transform = m.transform
      m.node.style.transition = m.transition
    }
    /* Run a pending hand-back now rather than dropping it: a new pull that
       cancelled it used to capture the old settle's `transition` as the box's
       "own" style and leave it there for good. */
    const flushRestore = () => {
      if (!restoring) return
      window.clearTimeout(restoring.timer)
      restore(restoring.moved)
      restoring = null
    }

    /* Settle to closed and hand the box its own styles back once the settle
       has run, so nothing of the gesture outlives it — a transform left on a
       scroller is a containing block for every fixed child inside it. */
    const close = () => {
      phase = "idle"
      armed = false
      start = null
      paint(0, true)
      const was = moved
      moved = null
      if (!was) return
      flushRestore()
      restoring = {
        moved: was,
        timer: window.setTimeout(() => {
          restoring = null
          restore(was)
        }, PULL_SETTLE_MS + 50),
      }
    }

    /** Back to idle without having moved anything. */
    const forget = () => {
      phase = "idle"
      start = null
      moved = null
    }

    const refresh = () => {
      phase = "refreshing"
      armed = false
      start = null
      paint(PULL_REST, true)
      const run = callbacks.current.onRefresh().then(
        () => null,
        (error: unknown) => ({ error })
      )
      void Promise.all([run, delay(MIN_REFRESH_MS)]).then(([failure]) => {
        if (disposed) return
        if (failure) callbacks.current.onError?.(failure.error)
        close()
      })
    }

    const onStart = (event: TouchEvent) => {
      if (phase === "refreshing") return
      /* A finger count that is not this pull's ends whatever it was: a second
         finger landing on a one-finger pull, or the first of a two-finger one. */
      if (event.touches.length !== fingers) {
        if (phase === "pulling") close()
        else forget()
        return
      }
      if (phase !== "idle") return
      if (!(event.target instanceof Element) || excluded(event.target)) return
      let node: HTMLElement | null
      if (fingers === 2) {
        node = scope ?? null
      } else {
        const scroller = scrollerAtTop(event.target)
        if (scroller === undefined) return
        node = scope ?? scroller
      }
      flushRestore()
      phase = "tracking"
      start = centroid(event.touches)
      startSpread = spread(event.touches)
      const measured = frameFor(node)
      frame = measured.frame
      hidden = measured.hidden
      moved = node ? { node, transform: node.style.transform, transition: node.style.transition } : null
    }

    const onMove = (event: TouchEvent) => {
      if (!start || (phase !== "tracking" && phase !== "pulling")) return
      if (event.touches.length !== fingers) return
      const at = centroid(event.touches)
      const dy = at.y - start.y
      const dx = at.x - start.x
      if (phase === "tracking") {
        if (fingers === 2) {
          if (Math.abs(spread(event.touches) - startSpread) > PINCH) return forget()
          /* Held from the first frame while it still looks like a pull down:
             a move let through inside the slop is the one the browser starts
             panning on, and every move after it arrives non-cancelable. */
          if (dy >= 0 && Math.abs(dx) <= Math.max(dy, SLOP) && event.cancelable) event.preventDefault()
        }
        if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return
        /* Direction is decided once, on the first real movement: sideways is
           a swipeable row or a tab strip, upwards is a scroll. Either way the
           gesture is not ours until the fingers lift. */
        if (dy <= 0 || Math.abs(dx) > dy) return forget()
        if (fingers === 2 && !event.cancelable) return forget()
        phase = "pulling"
      }
      if (fingers === 2 && event.cancelable) event.preventDefault()
      /* The box began scrolling under a one-finger pull (the finger turned
         back up past where it started): the scroll wins, nothing refreshes. */
      if (fingers === 1 && moved && moved.node.scrollTop > 0) return close()
      paint(rubberBand(Math.max(0, dy - SLOP), window.innerHeight), false)
      const nowArmed = drawn >= PULL_TRIGGER
      if (nowArmed && !armed) navigator.vibrate?.(10)
      armed = nowArmed
    }

    const onEnd = (event: TouchEvent) => {
      // One of two fingers lifting ends a two-finger pull; it is a release.
      if (event.touches.length >= fingers) return
      if (phase === "pulling") {
        if (armed) refresh()
        else close()
      } else if (phase === "tracking") forget()
    }

    const onCancel = () => {
      if (phase === "pulling") close()
      else if (phase === "tracking") forget()
    }

    const passive = { passive: true, capture: true } as const
    const claiming = { passive: fingers === 1, capture: true } as const
    const target = root as EventTarget
    target.addEventListener("touchstart", onStart as EventListener, passive)
    target.addEventListener("touchmove", onMove as EventListener, claiming)
    target.addEventListener("touchend", onEnd as EventListener, passive)
    target.addEventListener("touchcancel", onCancel, passive)
    return () => {
      disposed = true
      target.removeEventListener("touchstart", onStart as EventListener, passive)
      target.removeEventListener("touchmove", onMove as EventListener, claiming)
      target.removeEventListener("touchend", onEnd as EventListener, passive)
      target.removeEventListener("touchcancel", onCancel, passive)
      flushRestore()
      if (moved) restore(moved)
      setView(IDLE)
    }
  }, [active, root, scope, fingers])

  return active ? view : IDLE
}
