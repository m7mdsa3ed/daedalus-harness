/* ── A column opens beside the page ──
   Its width is one number on the spring (client-rust's sidebar), and the page
   beside it is laid out at every width on the way: what is centred stays centred,
   what is pinned to an edge stays on it, and there is never a part of the page
   that is not drawn yet.

   It once took its last width at once and was drawn sliding there. That is
   cheaper, and wrong to look at: the far side of the page jumped, and what the
   slide uncovered had to be painted by hand, in one colour, over a tab strip that
   is another. What makes the real thing smooth is that both nested docks answer
   in the same frame (`workspace/dock-step.ts`).

   Turned round halfway it goes on from where it is. At rest nothing is held: the
   stylesheet's own width is the last frame. */
import * as React from "react"

import { type Moving, SLIDE, resting, step } from "@/lib/glide"

/** By the clock, however few frames the page manages: with several threads side
    by side a frame is a long one, and counting less of it than it took played the
    whole slide in slow motion. Only a real stall is not made up for. */
const MAX_FRAME_S = 0.12

/** How far a column's contents move while the page's edge covers them, px. */
export const TUCK = 48

/** The column goes under the page rather than off the side of it (client-rust's
    shell): what is in it moves a little and fades with it, and it is the page's
    edge that covers and uncovers it. `shown` is 0 (gone) .. 1 (all of it), `null`
    lets go. On a transform, so nothing in it is laid out or painted again. */
export function tuck(el: HTMLElement, shown: number | null, side: "left" | "right" = "left"): void {
  const s = shown === null ? 1 : Math.min(1, Math.max(0, shown))
  el.style.transform = shown === null ? "" : `translateX(${(side === "left" ? s - 1 : 1 - s) * TUCK}px)`
  el.style.opacity = shown === null ? "" : `${s}`
  el.style.willChange = shown === null ? "" : "transform, opacity"
}

const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

/** Slide `column` whenever `open` turns. `width` reads how wide it stands, and
    `draw` holds it at a width, or lets it go (`null`). */
export function useColumnSlide(
  column: React.RefObject<HTMLElement | null>,
  open: boolean,
  width: (column: HTMLElement) => number,
  draw: (column: HTMLElement, width: number | null) => void
): void {
  const was = React.useRef(open)
  const from = React.useRef(0)
  /* Read in the render that turns it, while the page still shows where it was. */
  if (was.current !== open && column.current) from.current = width(column.current)
  const run = React.useRef<{ m: Moving; frame: number } | null>(null)
  const how = React.useRef({ width, draw })
  how.current = { width, draw }
  /* How wide it stood, open and shut, the last time each was at rest. Learning it
     by letting go, reading and taking hold again lays the page out twice before
     anything has moved. Wrong once a width is changed in the settings, for one
     slide: the last frame is always the stylesheet's own. */
  const known = React.useRef(new Map<boolean, number>())

  React.useLayoutEffect(() => {
    if (was.current === open) return
    was.current = open
    const el = column.current
    if (!el) return
    const moving = run.current
    if (!moving) known.current.set(!open, from.current)
    let to = known.current.get(open)
    if (to === undefined) {
      how.current.draw(el, null)
      to = how.current.width(el)
    }
    if (calm() || document.visibilityState !== "visible" || el.getClientRects().length === 0) {
      if (moving) cancelAnimationFrame(moving.frame)
      run.current = null
      how.current.draw(el, null)
      return
    }
    if (moving) {
      moving.m.to = to
      how.current.draw(el, moving.m.at)
      return
    }
    if (Math.abs(from.current - to) < 1) return how.current.draw(el, null)
    const m: Moving = { at: from.current, to, speed: 0 }
    how.current.draw(el, m.at)
    let last = 0
    const tick = (now: number) => {
      step(m, last ? Math.min((now - last) / 1000, MAX_FRAME_S) : 0, SLIDE, 0.25)
      last = now
      if (resting(m)) {
        run.current = null
        how.current.draw(el, null)
        return
      }
      how.current.draw(el, Math.max(0, m.at))
      if (run.current) run.current.frame = requestAnimationFrame(tick)
    }
    run.current = { m, frame: requestAnimationFrame(tick) }
  }, [column, open])

  React.useEffect(
    () => () => {
      if (run.current) cancelAnimationFrame(run.current.frame)
      run.current = null
    },
    []
  )
}
