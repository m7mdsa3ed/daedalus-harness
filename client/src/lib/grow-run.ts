/* ── A panel that comes out of its button ──
   client-rust's `float.rs` in the DOM. A menu is one shape: it starts as the
   control that was pressed, grows into the panel and shrinks back into the control
   when it is done. Its size runs a little ahead of its place, which is what makes
   it one body and not a slide.

   Two elements are drawn as that shape. The *ground* is a box of its own, wearing
   the panel's surface for the length of the journey, because a clipped element
   cannot also have a shadow. The *panel* is laid out at its full size from the first
   frame, so nothing inside it reflows, and is moved with the shape and clipped to
   it. At rest the ground is gone and the panel is as its stylesheet has it.

   Every number is on a spring in window coordinates, and where it is going is read
   again in each frame: closed while it is opening, opened while it is closing, or
   opened somewhere else, it goes on from where it is at the speed it has. */
import { type Feel, type Moving, GLIDE, MORPH, resting, step, still } from "@/lib/glide"

const MAX_FRAME_S = 0.034

const SIZE: Feel = { period: 0.34, damping: 0.82 }
const AWAY: Feel = { period: 0.26, damping: 1 }
/** The surface is there almost at once; what is written on it comes up behind. */
const VEIL = { in: { period: 0.1, damping: 1 }, out: { period: 0.24, damping: 1 } }
const INK = { in: GLIDE, out: { period: 0.12, damping: 1 } }

/** What the ground takes off the panel, so a caller's own classes count. */
const SURFACE = ["background-color", "background-image", "border-width", "border-style", "border-color", "box-shadow", "backdrop-filter"]

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** Where it comes from, and how round that is. */
export interface Source {
  box: Box
  round: number
}

const cornerOf = (el: Element): number => {
  const radius = getComputedStyle(el).borderTopLeftRadius
  return radius.endsWith("%") ? Infinity : parseFloat(radius) || 0
}

export const sourceOf = (el: Element): Source => ({ box: el.getBoundingClientRect(), round: cornerOf(el) })

export function growRun(
  ground: HTMLElement,
  panel: HTMLElement,
  /** Its positioner: the panel's box, which no movement of the panel changes. */
  frame: HTMLElement,
  /** The control, wherever it is by now. */
  source: () => Source | null
) {
  const view = panel.ownerDocument.defaultView ?? window
  const shape = [still(), still(), still(), still()] as [Moving, Moving, Moving, Moving]
  const round = still()
  const veil = still()
  const ink = still()
  let open = true
  let started = false
  let handle = 0
  let last = 0
  let corner = 0
  /* Base UI takes a closing panel away once nothing on it is animating, so
     something is, for as long as this takes. */
  let stay: Animation | null = null

  const rest = (): Box => {
    const { left, top } = frame.getBoundingClientRect()
    return { x: left, y: top, width: panel.offsetWidth, height: panel.offsetHeight }
  }
  /** The control, or where there is none to be seen a small one at the panel's near edge. */
  const from = (home: Box): Source => {
    const found = source()
    if (found && found.box.width > 0) return found
    const y = frame.dataset.side === "top" ? home.y + home.height - 28 : home.y
    return { box: { x: home.x, y, width: Math.min(home.width, 28), height: 28 }, round: 8 }
  }
  const put = (box: Box, now: boolean) => {
    const values = [box.x, box.y, box.width, box.height]
    shape.forEach((m, n) => (now ? Object.assign(m, still(values[n]!)) : (m.to = values[n]!)))
  }

  const dress = () => {
    if (panel.hasAttribute("data-growing")) return
    const worn = getComputedStyle(panel)
    corner = cornerOf(panel)
    for (const name of SURFACE) ground.style.setProperty(name, worn.getPropertyValue(name))
    ground.style.display = "block"
    panel.setAttribute("data-growing", "")
  }
  const undress = () => {
    panel.removeAttribute("data-growing")
    for (const name of ["transform", "clip-path", "opacity"]) panel.style.removeProperty(name)
    ground.style.display = "none"
  }

  const paint = (home: Box) => {
    const [x, y, w, h] = shape.map((m) => m.at) as [number, number, number, number]
    const [width, height] = [Math.max(2, w), Math.max(2, h)]
    const radius = Math.max(0, Math.min(round.at, width / 2, height / 2))
    ground.style.transform = `translate(${x - home.x}px, ${y - home.y}px)`
    ground.style.width = `${width}px`
    ground.style.height = `${height}px`
    ground.style.borderRadius = `${radius}px`
    ground.style.opacity = String(Math.min(1, Math.max(0, veil.at)))
    /* What is written keeps to the edge the panel hangs from. */
    const above = frame.dataset.side === "top"
    const drop = y - home.y + (above ? height - home.height : 0)
    const cut = home.height - height
    panel.style.transform = `translate(${x - home.x}px, ${drop}px)`
    panel.style.clipPath = `inset(${above ? cut : 0}px ${home.width - width}px ${above ? 0 : cut}px 0 round ${radius}px)`
    panel.style.opacity = String(Math.min(1, Math.max(0, ink.at)))
  }

  const tick = (now: number) => {
    const seconds = last ? Math.min((now - last) / 1000, MAX_FRAME_S) : 0
    last = now
    const home = rest()
    if (!started) {
      const origin = from(home)
      put(origin.box, true)
      Object.assign(round, still(Math.min(origin.round, origin.box.height / 2)))
      started = true
    }
    const end = open ? null : from(home)
    put(end?.box ?? home, false)
    round.to = end ? Math.min(end.round, end.box.height / 2) : corner
    veil.to = ink.to = open ? 1 : 0
    shape.forEach((m, n) => step(m, seconds, open ? (n < 2 ? MORPH : SIZE) : AWAY, 0.3))
    step(round, seconds, MORPH, 0.2)
    step(veil, seconds, open ? VEIL.in : VEIL.out, 0.01)
    step(ink, seconds, open ? INK.in : INK.out, 0.01)
    paint(home)
    if (!open && veil.at < 0.02) {
      handle = 0
      stay?.finish()
      return
    }
    if (open && [...shape, round, veil, ink].every(resting)) {
      handle = 0
      last = 0
      undress()
      return
    }
    handle = view.requestAnimationFrame(tick)
  }
  const wake = () => {
    dress()
    if (!handle) handle = view.requestAnimationFrame(tick)
  }

  return {
    grow() {
      open = true
      stay?.cancel()
      stay = null
      if (!started) {
        panel.style.opacity = "0"
        ground.style.opacity = "0"
      }
      wake()
    },
    shrink() {
      if (!started) return
      open = false
      if (!handle) {
        const home = rest()
        put(home, true)
        Object.assign(round, still(corner))
        Object.assign(veil, still(1))
        Object.assign(ink, still(1))
      }
      stay = panel.animate([{ visibility: "visible" }, { visibility: "visible" }], 2000)
      /* Taken back by an open. */
      stay.finished.catch(() => {})
      wake()
    },
    /** The panel is about to be put somewhere else: it goes there from here. */
    move() {
      if (!started) return
      if (!handle) {
        put(rest(), true)
        Object.assign(veil, still(1))
        Object.assign(ink, still(1))
      }
      wake()
    },
    stop() {
      view.cancelAnimationFrame(handle)
      handle = 0
      stay?.cancel()
      /* As it was found: the next run reads the surface off the panel. */
      undress()
    },
  }
}
