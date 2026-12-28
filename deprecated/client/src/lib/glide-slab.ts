/* ── The slab that glides ── one highlight's journey between rows, as a frame
   loop over one element (`lib/glide.ts` is the spring it moves on). Two things
   drive it: `ui/glider.tsx` for lists, `lib/workspace/tab-glide.ts` for the
   dock's tabs, whose strip is dockview's and holds no component of ours. */
import { AT_ONCE, GLIDE, QUICK, TRAIL, resting, step, still } from "@/lib/glide"

type Edges = [left: number, top: number, right: number, bottom: number]

/** The most one frame may advance: a frame that came late is one the eye did not
    see either, so the journey goes on from where it was (`lib/morph.ts`). */
const MAX_FRAME_S = 0.034
/** Further than this it would be a streak, not a move. */
const TOO_FAR = 700

const scrolls = (el: Element) => /auto|scroll/.test(getComputedStyle(el).overflowY)

/** The box a row moves with: the nearest scroller between it and `box`, or `box`.
    A highlight standing anywhere else is left behind by a scroll. */
export function boxOf(row: HTMLElement, box: HTMLElement): HTMLElement {
  for (let at = row.parentElement; at && at !== box; at = at.parentElement) if (scrolls(at)) return at
  return box
}

/** Where a row stands in `box`, or null where the highlight cannot follow it.
    Layout offsets, never a bounding rect: a menu opens under a scale, and a
    rect read then is a few percent short. */
function edgesOf(el: HTMLElement, box: HTMLElement): Edges | null {
  let x = el.offsetLeft
  let y = el.offsetTop
  let parent = el.offsetParent as HTMLElement | null
  while (parent && parent !== box) {
    x += parent.offsetLeft + parent.clientLeft
    y += parent.offsetTop + parent.clientTop
    parent = parent.offsetParent as HTMLElement | null
  }
  if (!parent) return null
  return [x, y, x + el.offsetWidth, y + el.offsetHeight]
}

/** One slab: `ground`, an absolute element in `box`, going `to` a row or away. */
export function slab(
  box: HTMLElement,
  ground: HTMLElement,
  {
    borrow,
    holds,
    landed,
  }: {
    /** The row it stands on gives up its own ground, or has it back. */
    borrow: (row: HTMLElement, on: boolean) => void
    /** Asked every frame: false, and it is gone at once. */
    holds?: (row: HTMLElement) => boolean
    /** It has stopped, on its row or away. */
    landed?: () => void
  }
) {
  /* Its own window's: a dock can be popped out into another one. */
  const view = box.ownerDocument.defaultView ?? window
  const calm = view.matchMedia("(prefers-reduced-motion: reduce)")
  let on: HTMLElement | null = null
  let place: Edges = [0, 0, 0, 0]
  /* How far each edge still is from where it belongs, so a list that moves under
     the highlight never leaves it behind. */
  const lag = [still(), still(), still(), still()]
  const seen = still()
  let frame = 0
  let last = 0

  const give = () => {
    if (on) borrow(on, false)
    on = null
  }
  const paint = () => {
    const [left, top, right, bottom] = place.map((edge, n) => edge + lag[n]!.at) as Edges
    ground.style.transform = `translate3d(${left}px, ${top}px, 0)`
    ground.style.width = `${Math.max(0, right - left)}px`
    ground.style.height = `${Math.max(0, bottom - top)}px`
    ground.style.opacity = String(Math.min(1, Math.max(0, seen.at)))
  }
  const vanish = () => {
    give()
    lag.forEach((edge) => Object.assign(edge, still()))
    Object.assign(seen, still())
    ground.style.opacity = "0"
  }
  const draw = (now: number) => {
    if (on && holds && !holds(on)) vanish()
    const seconds = last ? Math.min((now - last) / 1000, MAX_FRAME_S) : 0
    last = now
    if (on) {
      const next = edgesOf(on, box)
      if (next) place = next
      else {
        give()
        seen.to = 0
      }
    }
    lag.forEach((edge, n) => {
      /* Going left or up the near edge leads, going right or down the far one. */
      const leads = n < 2 ? edge.at > 0 : edge.at < 0
      step(edge, seconds, calm.matches ? AT_ONCE : leads ? GLIDE : TRAIL, 0.2)
    })
    step(seen, seconds, calm.matches ? AT_ONCE : QUICK, 0.01)
    paint()
    if (lag.every(resting) && resting(seen)) {
      frame = 0
      last = 0
      landed?.()
    } else frame = view.requestAnimationFrame(draw)
  }
  const wake = () => {
    if (!frame) frame = view.requestAnimationFrame(draw)
  }
  const leave = () => {
    give()
    seen.to = 0
    wake()
  }

  return {
    get on() {
      return on
    },
    wake,
    /** `from` is where it sets out when it is not already on its way. */
    to(el: HTMLElement, from?: HTMLElement) {
      if (el === on) return
      const next = edgesOf(el, box)
      if (!next || boxOf(el, box) !== box) return leave()
      const moving = seen.at > 0.3
      const start = moving ? place : from ? edgesOf(from, box) : null
      give()
      on = el
      borrow(on, true)
      const far = start !== null && Math.abs(start[1] - next[1]) > TOO_FAR
      lag.forEach((edge, n) => {
        edge.at = start && !far ? (moving ? edge.at : 0) + start[n]! - next[n]! : 0
        if (!moving || far) edge.speed = 0
      })
      if (from && !moving) Object.assign(seen, still(1))
      seen.to = 1
      place = next
      /* Now, not in the next frame: the row it left has already lost its ground. */
      paint()
      wake()
    },
    leave,
    /** Gone in this frame, its row wearing its own ground again. */
    vanish,
    stop() {
      view.cancelAnimationFrame(frame)
      give()
    },
  }
}
