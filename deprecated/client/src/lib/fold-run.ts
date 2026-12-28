/* ── A fold that can be turned round ──
   The height of a disclosure as one number on a spring (client-rust's
   `ui::fold`). Opened and closed again before it had finished, it goes on from the
   height it has at the speed it has; there is no animation to cancel, so there is
   nothing for a second click to break.

   The box is a frame loop and not a transition because where it is going moves:
   what it holds is still loading, streaming or folding something of its own, and
   its natural height is read again in every frame. At rest it holds no height at
   all, so the content is laid out as if nothing were round it. */
import { type Moving, FOLD_CLOSE, FOLD_OPEN, resting, step } from "@/lib/glide"

const MAX_FRAME_S = 0.034
const NEAR = 0.25
/** The content comes up behind the edge that uncovers it. */
const RISE_PX = 10
/** What may be drawn past the edges while it moves: a glyph on its way in from the
    header over the top (`useMarkMorph`), a card's ring at the sides. Never the foot. */
const BLEED = { top: 56, side: 12 }

/** The boxes that are moving, for what follows a row's height (`lib/morph.ts`): a
    fold is already an ease, and following it as well would play it twice. */
const moving = new Map<HTMLElement, { finished: Promise<void>; done: () => void }>()

/** Every fold under way inside `el`. */
export function foldsIn(el: Element): { finished: Promise<void> }[] {
  if (moving.size === 0) return []
  return [...moving].filter(([box]) => el.contains(box)).map(([, run]) => run)
}

export function foldRun(box: HTMLElement, content: HTMLElement, landed: (open: boolean) => void) {
  const m: Moving = { at: 0, to: 0, speed: 0 }
  let opening = true
  let ajar = 0
  let frame = 0
  let last = 0

  /* Not `offsetHeight`: the last fraction of a pixel would land as a step. */
  const tall = () => content.getBoundingClientRect().height

  const paint = () => {
    box.style.height = `${Math.max(0, m.at)}px`
    /* Only a fold that began or ends shut is a reveal. One that swaps what it
       holds is a box changing size, and its words stand still. */
    const part = ajar > 0 ? Math.min(1, Math.max(0, m.at / ajar)) : 1
    content.style.opacity = String(Math.min(1, Math.max(0, (part - 0.15) / 0.85)))
    content.style.transform = part < 1 ? `translateY(${(part - 1) * RISE_PX}px)` : ""
  }
  const rest = () => {
    frame = 0
    last = 0
    moving.get(box)?.done()
    moving.delete(box)
    if (opening) {
      for (const name of ["height", "overflow", "overflow-clip-margin", "clip-path"]) box.style.removeProperty(name)
      for (const name of ["opacity", "transform"]) content.style.removeProperty(name)
    }
    landed(opening)
  }
  const tick = (now: number) => {
    const seconds = last ? Math.min((now - last) / 1000, MAX_FRAME_S) : 0
    last = now
    const natural = tall()
    if (ajar > 0) ajar = natural
    m.to = opening ? natural : 0
    step(m, seconds, opening ? FOLD_OPEN : FOLD_CLOSE, NEAR)
    if (resting(m)) return rest()
    paint()
    frame = requestAnimationFrame(tick)
  }
  return {
    /** Open or shut, from wherever it is. `from` is the height it had, for one that
        was standing still. */
    go(open: boolean, from: number) {
      opening = open
      if (!frame) {
        m.at = from
        m.speed = 0
        last = 0
        ajar = open && from > 0 ? 0 : Math.max(1, content.offsetHeight)
        let done = () => {}
        moving.set(box, { finished: new Promise((resolve) => (done = resolve)), done: () => done() })
        box.style.overflow = "clip"
        box.style.setProperty("overflow-clip-margin", `${BLEED.top}px`)
        box.style.clipPath = `inset(-${BLEED.top}px -${BLEED.side}px 0 -${BLEED.side}px)`
        frame = requestAnimationFrame(tick)
      } else if (!open && ajar === 0) ajar = Math.max(1, content.offsetHeight)
      m.to = open ? tall() : 0
      paint()
    },
    stop() {
      cancelAnimationFrame(frame)
      frame = 0
      moving.get(box)?.done()
      moving.delete(box)
    },
  }
}
