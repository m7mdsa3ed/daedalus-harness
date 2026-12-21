/* ── Morphs ── one box handed from where it was to where it is.

   The thread prototypes (`public/prototypes`, `shared-stage.js`) name the boxes
   that are the same thing either side of a change — the words in the composer
   and the bubble they become, a queued row and its message, the settings pill
   and the staged card — and let the View Transitions API move one into the
   other. A document-wide transition snapshots the whole app on every change
   (docs/client.md, the assistant island), so this is that morph drawn by hand,
   one pair at a time:

     takeoff(name, el, words)   the box is about to leave: its rect, its corner
                                and a copy of it are kept for a moment
     land(name, el, words)      the box it became has mounted: a ghost flies
                                from the kept rect to this element, the copy
                                fading out of it and a copy of `el` fading in,
                                while `el` itself waits invisibly at its place
     morph(from, to)            both ends exist right now (a pill opening
                                into its card)
     morphOut(from, to)         `from` is unmounting (the card folding back)
                                — the composer's pair, never a dock panel
     unfoldFrom(el, mark)       no ghost: `el` opens out of `mark` where it
     foldInto(el, mark)         stands, and closes back into it (a step's detail)

   The ghost is drawn in the thread's own layer (`[data-morph-layer]`, a child
   of `[data-morph-scope]`), above the docked composer: the transcript's
   scroller is paint-contained, so a bubble transformed in place could never
   rise out from under the card it came from. The ghost re-reads its target
   every frame, because the target moves — the transcript follows the stream
   and a new row rises in — and a flight that ends where the row *was* would
   jump at the end.

   A flight is matched inside one scope, so the same thread open in two tabs
   never throws a bubble across the dock, and by its words, so two queued rows
   leaving together land in their own messages. Nothing here is state: a flight
   nobody lands expires, and every door is a no-op under reduced motion, the
   reader's Calm motion, or a scope with no layer. */
import * as React from "react"

import { EMPHASIZED_CSS } from "@/lib/surface-motion"
import type { Row } from "@/lib/transcript-rows"

/** What a flight carries. `msg` is a message's words, wherever they are held;
    `run-<id>` is a workflow run moving between its row and the composer. */
export type MorphName = "msg" | `run-${string}`

interface Flight {
  name: MorphName | null
  words: string | null
  rect: DOMRect
  radius: number
  copy: HTMLElement | null
  scope: Element
  at: number
}

/** How long a taken-off box waits for the element it becomes. A send that
    takes longer than this to come back draws its ordinary entrance instead. */
const TTL_MS = 1600
const FLIGHT_MS = 520
const SETTLE_MS = 360
/** The most one frame may advance a flight. What a ghost flies to is often
    mounting under it (a panel's first render), and a frame delivered 400ms late
    would otherwise find the flight nearly over: the box sat on its start, then
    was at its end. Stalled frames stretch the flight instead of skipping it. */
const MAX_FRAME_MS = 34
/** However stalled, a flight is over by now and its target is given back. */
const GIVE_UP_MS = FLIGHT_MS * 4
/* The prototypes' `--spring`, as the damped spring it was sampled from: a
   fast start and about one percent of overshoot, settled inside FLIGHT_MS. */
const ZETA = 0.82
const OMEGA = 17
/* The one emphasized curve, shared with the surfaces motion (surface-motion.ts):
   a card growing out of a reading and the voice island growing out of its pill
   are the same gesture and must not be two curves. */
const EMPHASIZED = EMPHASIZED_CSS
/** The id on the height settle, so the dock's measurement can wait it out
    the way it waits out a height transition (`thread-view.tsx`). */
export const HEIGHT_ANIMATION_ID = "morph-height"

let flights: Flight[] = []
/** Elements a ghost is on its way to: one flight per target, so an effect run
    twice (strict mode) or two boxes becoming one never double-expose it. */
const arrivals = new WeakSet<Element>()

const reduced =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null

/** Spring progress for a flight `t` (0..1) of the way through its time. */
export function springAt(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const x = (t * FLIGHT_MS) / 1000
  const damped = OMEGA * Math.sqrt(1 - ZETA * ZETA)
  return 1 - Math.exp(-ZETA * OMEGA * x) * (Math.cos(damped * x) + ((ZETA * OMEGA) / damped) * Math.sin(damped * x))
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim()

/** Whether two strings are one message. What is sent may trail blocks the box
    never showed (`<tasks>`, `<context>`), so a prefix is a match. */
export function sameWords(a: string, b: string): boolean {
  const x = squash(a)
  const y = squash(b)
  if (x === y) return true
  if (!x || !y) return false
  return x.startsWith(y) || y.startsWith(x)
}

const scopeOf = (el: Element) => el.closest("[data-morph-scope]")

/* Scopes nest: a thread's dock holds the thread's own view. Two ends in nested
   scopes share the outer one, whose layer covers both; two ends in unrelated
   scopes (another tab's thread) share nothing. */
const sharedScope = (a: Element, b: Element) => (a === b || a.contains(b) ? a : b.contains(a) ? b : null)

function still(scope: Element): boolean {
  return !!reduced?.matches || scope.querySelector('[data-motion="calm"]') !== null
}

/* A bubble's corner is its content's, not its wrapper's. */
export function radiusOf(el: Element): number {
  const own = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0
  if (own > 0 || !el.firstElementChild) return own
  return parseFloat(getComputedStyle(el.firstElementChild).borderTopLeftRadius) || 0
}

/** Whether an element is a ghost's own: a copy keeps the attributes it is
    styled by (`data-slot`), so a query for "the pill" or "the queued row" can
    find one mid-flight. Nothing flies to a copy — a ghost aimed at its own
    contents chases itself off the page. */
export const inFlight = (el: Element) => el.closest("[data-morph-layer]") !== null

/* What a copy drops of its original's placement: it fills the pane it rides. */
const PLACED = {
  position: "relative",
  inset: "auto",
  margin: "0",
  width: "100%",
  height: "100%",
  maxWidth: "none",
  maxHeight: "none",
  boxSizing: "border-box",
  transform: "none",
  translate: "none",
  animation: "none",
  transition: "none",
  opacity: "1",
  listStyle: "none",
} as const

/* A copy that draws like the original but is nothing: no ids to collide, no
   caret to take, and none of the placement the original's parent gave it. */
export function copyOf(el: Element): HTMLElement | null {
  /* A whole panel can be a long list; past this a flight goes without it. */
  if (el.getElementsByTagName("*").length > 2000) return null
  const node = el.cloneNode(true)
  if (!(node instanceof HTMLElement)) return null
  for (const part of [node, ...node.querySelectorAll<HTMLElement>("[id], [contenteditable]")]) {
    part.removeAttribute("id")
    part.removeAttribute("contenteditable")
  }
  Object.assign(node.style, PLACED)
  return node
}

/* The properties that draw a box, which is all a copy in flight has to say. A
   computed style is around 885 declarations per node, and reading every one of
   them back to write it again cost about 130ms on a 23-node dock tab — one
   blocking task, spent mid-gesture, because the tab overview built its ghost on
   the frame the finger was already moving. A copy is a picture: what it does not
   set, it inherits from the pane it rides, and nothing a flight does is read
   from the copy. So these are written, and the rest is left alone. */
const SNAPSHOT_PROPS = [
  /* the box itself */
  "display", "position", "top", "right", "bottom", "left", "inset",
  "width", "height", "min-width", "min-height", "max-width", "max-height", "box-sizing",
  "padding-top", "padding-right", "padding-bottom", "padding-left",
  "margin-top", "margin-right", "margin-bottom", "margin-left",
  "overflow-x", "overflow-y", "z-index", "isolation", "box-shadow", "opacity", "visibility",
  "transform", "transform-origin", "translate", "scale", "rotate", "filter", "backdrop-filter",
  "clip-path", "mix-blend-mode", "object-fit", "aspect-ratio", "vertical-align",
  /* how its children sit in it */
  "flex-direction", "flex-wrap", "flex-grow", "flex-shrink", "flex-basis",
  "align-items", "align-content", "justify-content", "justify-items", "gap", "row-gap", "column-gap",
  "grid-template-columns", "grid-template-rows",
  /* its edge */
  "background-color", "background-image", "background-clip", "background-origin",
  "background-size", "background-position",
  "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "border-top-style", "border-right-style", "border-bottom-style", "border-left-style",
  "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
  "outline-color", "outline-style", "outline-width", "outline-offset",
  /* its words, and its glyphs */
  "color", "font-family", "font-size", "font-weight", "font-style", "font-variant-numeric",
  "line-height", "letter-spacing", "word-spacing", "text-transform", "text-decoration-line",
  "text-shadow", "text-align", "text-overflow", "white-space", "white-space-collapse",
  "list-style-type", "user-select", "pointer-events", "cursor",
  "fill", "fill-opacity", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-opacity",
] as const

/** The custom properties a run of declarations names (`var(--x)`,
    `var(--x, fallback)`), deduplicated. */
export function referencedVars(css: string): Set<string> {
  const names = new Set<string>()
  for (const match of css.matchAll(/var\(\s*(--[\w-]+)/g)) names.add(match[1])
  return names
}

/* The variables a dock tab is sized and drawn by, and cannot inherit into the
   copy: its strip's own (`--dock-control-h`, `--dock-tab-h`, `--frame-p`) reach
   it through the strip and through arbitrary-value utilities that never name
   them, so a copy outside the strip resolved them to nothing — a 32px control
   came out 20px. */
const SNAPSHOT_VARS = ["--dock-control-h", "--dock-chip-h", "--dock-tab-h", "--dock-corner", "--frame-p", "--tab-pad"]

/** One node's declarations as CSS text: what it says that the copy does not
    already say, plus `vars` on the root, which is where they inherit from. */
function declarations(style: CSSStyleDeclaration, before?: CSSStyleDeclaration, vars?: Map<string, string> | null): string {
  let css = ""
  for (const prop of SNAPSHOT_PROPS) {
    const value = style.getPropertyValue(prop)
    if (!value || (before && before.getPropertyValue(prop) === value)) continue
    css += `${prop}:${value};`
  }
  if (vars) for (const [name, value] of vars) css += `${name}:${value};`
  return css
}

/** `copyOf`, for a copy drawn outside the reach of the rules that style the
    original (a dock tab is drawn by its strip's selectors and variables): every
    node wears its computed style, so the copy is a picture of the box wherever
    it is put. Small boxes only — it reads a style per node. */
export function snapshotOf(el: Element): HTMLElement | null {
  const node = copyOf(el)
  if (!node) return null
  const from = [el, ...el.querySelectorAll("*")]
  const to = [node, ...node.querySelectorAll("*")]
  if (from.length !== to.length || from.length > 80) return node
  /* The copy is parked where it will be drawn first, and its own computed style
     is read before the placement is dropped: a declaration equal to what the
     copy already says is not written, and one the placement would hide is
     written after it. `min-height` is `0px` under that placement and `auto` on
     the real box, so the order is what keeps the copy exact. */
  const park = document.createElement("div")
  park.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;overflow:hidden;visibility:hidden"
  el.parentElement?.append(park)
  park.append(node)
  const own = to.map((part) => getComputedStyle(part))
  Object.assign(node.style, PLACED)
  /* The tab's own sizing variables, read from the box once and set on the copy's
     root: a custom property inherits, so one write dresses every node under it,
     and a copy outside the strip would otherwise resolve `var(--dock-control-h)`
     to nothing — a 32px control came out 20px. */
  const root = getComputedStyle(el)
  const vars = new Map<string, string>()
  for (const name of [...SNAPSHOT_VARS, ...referencedVars(declarations(root))]) {
    const value = root.getPropertyValue(name)
    if (value) vars.set(name, value)
  }
  for (let i = 0; i < from.length; i++) {
    const target = to[i]
    if (!(target instanceof HTMLElement || target instanceof SVGElement)) continue
    const style = getComputedStyle(from[i])
    const before = own[i]
    const css = declarations(style, before, i === 0 ? vars : null)
    if (css) target.style.cssText = css
    target.style.setProperty("transition", "none")
  }
  park.remove()
  /* The root is a copy of the box, but it rides the pane: placement from
     `PLACED`, and the box's own size is the pane's, never the original's. */
  Object.assign(node.style, PLACED)
  return node
}

function prune(now: number) {
  if (flights.length > 0) flights = flights.filter((flight) => now - flight.at < TTL_MS)
}

/** The box is about to leave. Call it while the element still draws what is
    leaving: before the state that clears it, or from a layout-effect cleanup
    (React detaches the node after those run). */
export function takeoff(name: MorphName, el: Element | null | undefined, words?: string): void {
  if (!el) return
  const scope = scopeOf(el)
  if (!scope || still(scope)) return
  const rect = el.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return
  const now = performance.now()
  prune(now)
  flights.push({
    name,
    words: words === undefined ? null : words,
    rect,
    radius: radiusOf(el),
    copy: copyOf(el),
    scope,
    at: now,
  })
  /* Nothing else prunes a flight nobody lands, and it holds a copy of the box
     (up to 2000 nodes) until the next takeoff or landing asks. */
  window.setTimeout(() => prune(performance.now()), TTL_MS + 50)
}

/** The box it became is here. Lands the newest matching flight on `el`;
    false when there was none, which is every mount that is not an arrival. */
export function land(name: MorphName, el: HTMLElement | null | undefined, words?: string): boolean {
  if (!el || flights.length === 0) return false
  prune(performance.now())
  const scope = scopeOf(el)
  if (!scope) return false
  for (let i = flights.length - 1; i >= 0; i--) {
    const flight = flights[i]
    if (flight.name !== name) continue
    const shared = sharedScope(flight.scope, scope)
    if (!shared) continue
    if (flight.words !== null && words !== undefined && !sameWords(flight.words, words)) continue
    /* Not laid out yet: the flight is kept rather than spent on nothing. */
    const box = el.getBoundingClientRect()
    if (box.width < 1 || box.height < 1) return false
    flights.splice(i, 1)
    return fly(flight, el, shared)
  }
  return false
}

/** Both ends exist now: `from` becomes `to` (a pill opening into its card, a
    card folding back into its pill). `from` may be on its way out. */
export function morph(from: Element | null | undefined, to: HTMLElement | null | undefined): boolean {
  if (!from || !to) return false
  const a = scopeOf(from)
  const b = scopeOf(to)
  const scope = a && b ? sharedScope(a, b) : null
  if (!scope || still(scope)) return false
  const rect = from.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return false
  return fly({ name: null, words: null, rect, radius: radiusOf(from), copy: copyOf(from), scope, at: 0 }, to, scope)
}

/** `from` is unmounting and becomes `to`. Call it from a layout-effect
    cleanup, where the node still draws. What it looked like is kept now and
    flown once the commit is over — and only if the node really left: a
    cleanup that was not an unmount (strict mode's rehearsal) flies nothing. */
export function morphOut(from: Element | null | undefined, to: () => HTMLElement | null): void {
  if (!from) return
  const scope = scopeOf(from)
  if (!scope || still(scope)) return
  const rect = from.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return
  const flight: Flight = { name: null, words: null, rect, radius: radiusOf(from), copy: copyOf(from), scope, at: 0 }
  /* Twice: once the commit is over, and a frame later for a host that takes
     the node away, or shows what it folds into, on its own clock (a dock). */
  let tries = 2
  const attempt = () => {
    if (!scope.isConnected) return
    const target = from.isConnected ? null : to()
    const home = target ? scopeOf(target) : null
    const shared = home ? sharedScope(scope, home) : null
    /* The resolver rides along: what a panel folds into can change under the
       flight (a host re-laying out a frame late, which swaps the readings a
       narrow panel folds behind one key for the readings themselves). */
    if (target && shared && fly(flight, target, shared, to)) return
    if (--tries > 0) requestAnimationFrame(attempt)
  }
  queueMicrotask(attempt)
}

const mix = (a: number, b: number, p: number) => a + (b - a) * p
const clamp01 = (x: number) => Math.min(1, Math.max(0, x))
/** A crossfade's share, eased at both ends so neither copy snaps in or out. */
const smooth = (x: number) => {
  const c = clamp01(x)
  return c * c * (3 - 2 * c)
}
/* A flight's handover is a focus pull, not a dissolve: the box that is leaving
   softens as it goes and the one arriving sharpens into place, so mid-flight
   reads as one thing changing rather than two things overlaid. The blur is a
   filter on a box the ghost clips; past this area it is left out, since a
   long message blurred every frame is the one costly thing a flight could do. */
const LEAVE_BLUR_PX = 6
const ARRIVE_BLUR_PX = 4
const MAX_BLUR_AREA = 360_000
/** How far a box rises toward the reader at the middle of its flight. */
const LIFT_SCALE = 0.012

function pane(node: HTMLElement | null, rect: DOMRect): HTMLElement {
  const box = document.createElement("div")
  box.className = "morph-pane"
  box.style.width = `${rect.width}px`
  box.style.height = `${rect.height}px`
  if (node) box.append(node)
  return box
}

function fly(flight: Flight, el: HTMLElement, scope: Element, retarget?: () => HTMLElement | null): boolean {
  const layer = scope.querySelector<HTMLElement>(":scope > [data-morph-layer]")
  if (!layer || still(scope) || typeof el.animate !== "function") return false
  /* A hidden tab draws no frames: the ghost would hang where it started until
     the reader came back. And a target already being flown to keeps its one. */
  if (document.visibilityState !== "visible" || arrivals.has(el) || inFlight(el)) return false
  const from = flight.rect
  const to = el.getBoundingClientRect()
  if (to.width < 1 || to.height < 1) return false
  /* Nothing to see: the same box (a strict-mode remount), or a target the
     reader has scrolled away from. */
  const frame = layer.getBoundingClientRect()
  const moved =
    Math.abs(from.left - to.left) + Math.abs(from.top - to.top) + Math.abs(from.width - to.width) + Math.abs(from.height - to.height)
  if (moved < 4 || to.bottom < frame.top - 64 || to.top > frame.bottom + 64) return false
  const arriving = copyOf(el)
  if (!arriving) return false

  const ghost = document.createElement("div")
  ghost.className = "morph-ghost"
  ghost.inert = true
  ghost.setAttribute("aria-hidden", "true")
  const leavingPane = flight.copy ? pane(flight.copy, from) : null
  const arrivingPane = pane(arriving, to)
  const focusPull = Math.max(from.width * from.height, to.width * to.height) <= MAX_BLUR_AREA
  if (leavingPane) ghost.append(leavingPane)
  ghost.append(arrivingPane)

  /* The real element keeps its place and its layout, unseen, for exactly the
     flight: an animation rather than a style, so nothing is left to undo and
     React's own `style` is never written over. */
  const hide = (node: HTMLElement) => node.animate([{ opacity: 0 }, { opacity: 0 }], { duration: GIVE_UP_MS + 100 })
  let target = el
  let hidden = hide(target)
  let toRadius = radiusOf(target)
  let lastAt = to
  /* The arriving copy is a picture of the target, and a target may still be
     filling in when it mounts: a sent image's tile is a placeholder until its
     bytes land, mid-flight, and the bubble grows around the picture. So it is
     taken again whenever the target changes — its tree, or its size — or the
     ghost grows around a picture of what it was and the real box snaps in at
     the end. */
  let pictured = { width: to.width, height: to.height }
  let stale = false
  const watch = new MutationObserver(() => {
    stale = true
  })
  const observe = (node: HTMLElement) => {
    watch.disconnect()
    watch.observe(node, { subtree: true, childList: true, attributes: true, characterData: true })
  }
  const picture = (box: DOMRect) => {
    const copy = copyOf(target)
    arrivingPane.replaceChildren(...(copy ? [copy] : []))
    arrivingPane.style.width = `${box.width}px`
    arrivingPane.style.height = `${box.height}px`
    pictured = { width: box.width, height: box.height }
    stale = false
  }
  observe(target)
  /* The flight's own clock, advanced a frame at a time (MAX_FRAME_MS). Read off
     `performance.now()`, not the frame's timestamp: a late frame carries the
     time it was due, not the time it is drawn. */
  let clock = 0
  let lastFrame = performance.now()
  let over = false
  arrivals.add(target)
  const end = () => {
    if (over) return
    over = true
    clearTimeout(giveUp)
    watch.disconnect()
    arrivals.delete(target)
    ghost.remove()
    hidden.cancel()
  }
  /* A timer, because frames stop where timers do not (a tab put away). */
  const giveUp = setTimeout(end, GIVE_UP_MS)
  /* The target went away under the flight — unmounted, or hidden by a layout
     that moved on. Ask where the thing is now; the ghost carries on to that
     box, wearing its copy, and the one it was aimed at is given back. */
  const reaim = (): boolean => {
    const next = retarget?.()
    if (!next || next === target || arrivals.has(next) || inFlight(next) || !layer.parentElement?.contains(next)) return false
    const box = next.getBoundingClientRect()
    if (box.width < 1 || box.height < 1) return false
    arrivals.delete(target)
    hidden.cancel()
    target = next
    arrivals.add(target)
    hidden = hide(target)
    toRadius = radiusOf(target)
    observe(target)
    picture(box)
    return true
  }
  const frameAt = () => {
    if (over) return
    if (!layer.isConnected) return end()
    if (!target.isConnected && !reaim()) return end()
    const wall = performance.now()
    /* Stretched only while the box is travelling (the spring is home by half
       time); the settle after it runs on the wall clock, so a stall does not
       also hold the real element back once the ghost is standing on it. */
    clock += clock < FLIGHT_MS / 2 ? Math.min(wall - lastFrame, MAX_FRAME_MS) : wall - lastFrame
    lastFrame = wall
    const t = Math.min(1, clock / FLIGHT_MS)
    const p = springAt(t)
    let at = target.getBoundingClientRect()
    /* No box: re-aimed if the thing is somewhere else now, else the flight
       ends where the target last stood rather than at the page's corner. */
    if (at.width < 1 && at.height < 1) at = reaim() ? target.getBoundingClientRect() : lastAt
    else if (stale || Math.abs(at.width - pictured.width) >= 1 || Math.abs(at.height - pictured.height) >= 1) picture(at)
    lastAt = at
    const base = layer.getBoundingClientRect()
    const width = Math.max(1, mix(from.width, at.width, p))
    const height = Math.max(1, mix(from.height, at.height, p))
    /* Lifted off the page mid-flight, flat at both ends: a shadow and an edge
       (index.css) and a hair of scale, all of which are nothing where the
       ghost stands on the real boxes. */
    const lift = Math.sin(Math.PI * clamp01(p))
    ghost.style.transform = `translate3d(${mix(from.left, at.left, p) - base.left}px, ${mix(from.top, at.top, p) - base.top}px, 0) scale(${1 + LIFT_SCALE * lift})`
    ghost.style.width = `${width}px`
    ghost.style.height = `${height}px`
    ghost.style.borderRadius = `${Math.min(mix(flight.radius, toRadius, p), Math.min(width, height) / 2)}px`
    ghost.style.setProperty("--morph-lift", String(lift))
    /* The prototypes' crossfade: the old box is gone by half way, the new one
       whole a little later, so the two never read as a double exposure. */
    const gone = smooth(t / 0.5)
    const here = smooth(t / 0.7)
    if (leavingPane) {
      leavingPane.style.opacity = String(1 - gone)
      if (focusPull) leavingPane.style.filter = `blur(${(gone * LEAVE_BLUR_PX).toFixed(2)}px)`
    }
    arrivingPane.style.opacity = String(here)
    if (focusPull) arrivingPane.style.filter = here < 1 ? `blur(${((1 - here) * ARRIVE_BLUR_PX).toFixed(2)}px)` : "none"
    if (t >= 1) return end()
    requestAnimationFrame(frameAt)
  }
  layer.append(ghost)
  /* The first frame is drawn here, in the commit that mounted the target, so
     the target is never painted at its place before its ghost has left. */
  frameAt()
  return true
}

/* ── In place ──
   A step's detail and the mark it hangs from are one thing too, but not one a
   ghost can carry: the layer is over the docked composer, so a detail opening
   at the foot of the transcript would sail across the card, and a copy of a
   diff or a terminal is neither cheap nor faithful outside the transcript's own
   styles. So the box itself is animated where it stands: clipped to a disc the
   mark's size, in the mark's column, and slid to the mark's centre line. The
   caller keeps animating the box's height (a step's own disclosure does), and
   gives its timing so the two move as one. */

type Box = Pick<DOMRect, "left" | "top" | "width" | "height">
export interface FoldTiming {
  duration: number
  easing: string
}

/** Where `box` is when it is its mark: how far it slides, and how much of its
    width is clipped away either side. As wide as the mark — a step's disc, a
    run's stack of them as a pill — and kept inside the box's own width (a mark
    at the row's end, in a right-to-left row, clips from the start instead).
    Null when either has no box. */
export function foldFrame(box: Box, mark: Box): { dx: number; dy: number; left: number; right: number; radius: number } | null {
  if (box.width < 1 || mark.width < 1 || mark.height < 1) return null
  const room = Math.max(0, box.width - mark.width)
  const left = Math.min(room, Math.max(0, mark.left - box.left))
  return {
    dx: mark.left - (box.left + left),
    dy: mark.top + mark.height / 2 - box.top,
    left,
    right: room - left,
    radius: Math.min(mark.width, mark.height) / 2,
  }
}

const AT_REST: Keyframe = {
  transform: "translate(0px, 0px)",
  clipPath: "inset(0px 0px 0px 0px round 0px)",
  backgroundColor: "transparent",
  opacity: 1,
}
/** How much of a detail is still drawn where it is its mark: the shape is the
    mark's wash, so the words thin out on the way in rather than being cut. */
const AT_MARK_OPACITY = 0.55
const folding = new WeakMap<Element, Animation>()

/* In place needs no layer, so it runs wherever the rows are drawn (the helper
   transcripts, the island): calm is read off the transcript the box is in, and
   off the scope for a row drawn beside one (the inspector's). */
function quiet(el: Element): boolean {
  if (reduced?.matches || el.closest('[data-motion="calm"]')) return true
  const scope = scopeOf(el)
  return !!scope && still(scope)
}

function atMark(el: Element, mark: Element): Keyframe | null {
  const frame = foldFrame(el.getBoundingClientRect(), mark.getBoundingClientRect())
  if (!frame) return null
  return {
    transform: `translate(${frame.dx}px, ${frame.dy}px)`,
    /* A mark is a tile with a soft corner, never a disc (run-chips.tsx). */
    clipPath: `inset(0px ${frame.right}px 0px ${frame.left}px round ${Math.min(frame.radius, 6)}px)`,
    /* The box wears its mark's colour where it is the mark: a detail with no
       ground of its own would otherwise be words vanishing, not a shape. */
    backgroundColor: `color-mix(in oklab, ${getComputedStyle(mark).color} 16%, transparent)`,
    opacity: AT_MARK_OPACITY,
  }
}

/** The widest thing that is still a mark (a tile, a chip, a short pill). */
const MARK_MAX_PX = 44
const BEAT_MS = 460

/** The mark takes what folded into it, or lets go of what opens: one beat.
    A tile swells a little and lets a ring of its own colour go, the way a
    drop lands; anything larger (a row's head standing in for a mark, a
    composer reading) only breathes, since a ring that size is a flash. */
function beat(mark: Element, delay: number): void {
  if (typeof mark.animate !== "function") return
  const small = mark instanceof HTMLElement && mark.offsetWidth > 0 && mark.offsetWidth <= MARK_MAX_PX
  const timing = { duration: BEAT_MS, delay, easing: EMPHASIZED }
  mark.animate([{ scale: "1" }, { scale: small ? "1.16" : "1.04", offset: 0.35 }, { scale: "1" }], timing)
  if (!small) return
  /* Its own animation, so a mark that already wears a shadow keeps the scale
     if the ring cannot be composed with it. */
  mark.animate(
    [
      { boxShadow: "0 0 0 0 color-mix(in oklab, currentColor 30%, transparent)" },
      { boxShadow: "0 0 0 5px color-mix(in oklab, currentColor 0%, transparent)" },
    ],
    { ...timing, easing: "cubic-bezier(0.2, 0, 0, 1)" }
  )
}

/** A mark whose step just settled, or any small thing that just changed. */
export function pulse(el: Element | null | undefined): void {
  if (el && !quiet(el) && document.visibilityState === "visible") beat(el, 0)
}

/** Whether a step's title is replaced as a new sentence (a crossfade) rather
    than rewritten in place: only in the render where the step stops running
    and its words are different. While it runs the title is being typed — a
    command streaming in — and a remount per chunk is a flicker. Only strings
    are compared: a node is a new object every render and says nothing. */
export function titleSettles(was: { active: boolean; title: unknown }, now: { active: boolean; title: unknown }): boolean {
  if (!was.active || now.active) return false
  return typeof was.title === "string" && typeof now.title === "string" && was.title !== now.title
}

/** A mark whose step just failed: it does not take the result, it flinches.
    Two pixels either side and home, on `translate` so it composes with the
    scale a beat or an entrance may still be running on the same mark. */
export function nudge(el: Element | null | undefined): void {
  if (!el || typeof el.animate !== "function" || quiet(el) || document.visibilityState !== "visible") return
  el.animate(
    [{ translate: "0px" }, { translate: "-2px" }, { translate: "2px" }, { translate: "-1px" }, { translate: "0px" }],
    { duration: 380, easing: "cubic-bezier(0.2, 0, 0, 1)" }
  )
}

/* Started on the clock of the frame that asked, not of the frame that first
   paints it: opening a step mounts its whole detail, and an animation left to
   start when that long frame ends runs behind the height the caller is
   animating from the commit — a tall sliver widening, not a box growing. */
function run(el: HTMLElement, frames: Keyframe[], timing: KeyframeAnimationOptions): Animation {
  const animation = el.animate(frames, timing)
  const now = document.timeline.currentTime
  if (now !== null) animation.startTime = now
  return animation
}

/** `el` has just started opening: it grows out of `mark`. With no mark it
    only takes back a fold a re-open cut short. */
export function unfoldFrom(el: HTMLElement | null | undefined, mark: Element | null | undefined, timing: FoldTiming): void {
  if (!el || typeof el.animate !== "function") return
  /* A fold is filled forwards, so it is cancelled whatever happens next. */
  folding.get(el)?.cancel()
  folding.delete(el)
  if (!mark || quiet(el)) return
  const from = atMark(el, mark)
  if (!from) return
  run(el, [from, AT_REST], timing)
  beat(mark, 0)
}

/** `el` has just started closing: it shrinks into `mark`, and stays there
    until whoever is closing it takes it away. */
export function foldInto(el: HTMLElement | null | undefined, mark: Element | null | undefined, timing: FoldTiming): void {
  if (!el || !mark || typeof el.animate !== "function" || quiet(el)) return
  const to = atMark(el, mark)
  if (!to) return
  folding.get(el)?.cancel()
  folding.set(el, run(el, [AT_REST, to], { ...timing, fill: "forwards" }))
  beat(mark, timing.duration * 0.6)
}

/* ── A step arriving: a point opening into its card ──
   A new tool call, thought or group used to scale-pop in (`harness-row-land`,
   `harness-item-in`). That reads as a block being stamped onto the page — the
   opposite of a thing happening. Instead the row starts as its own mark: the
   step's glyph node, clipped to that node's box, and grows out of it to the
   full line or card, the way an opened step grows out of its mark
   (`unfoldFrom`). The *layout* height plays on the same clock, so the rows
   below are pushed down by the edge rather than jumped by a whole row on the
   frame the row mounts.
   Only a row's own mount starts this: a row that was already standing, or one
   that only moved (`data-rejoined`), plays nothing. The node is left to itself
   — its own `harness-mark-in` pop is the point this grows from. */
export const GROW_FROM_MARK_MS = 620
const MARK_GROW = { duration: GROW_FROM_MARK_MS, easing: EMPHASIZED_CSS } as const
/** The opening each box is playing. A second call while it runs (strict
    mode's rehearsed effect, two wrappers both arriving) would measure the box
    mid-opening and replay to that height, leaving it short until the end. */
const opening = new WeakMap<Element, Animation>()

/** Where a row's "point" is: its own glyph node, or — for a thought drawn as
    prose, which has no glyph — a glyph-sized square at the start of its head
    line. Null when the row holds neither. */
function markOf(el: HTMLElement): { rect: DOMRect; width: number; height: number } | null {
  const node = el.querySelector<HTMLElement>(".step-node, .step-mark")
  if (node) {
    /* The node is mid-`harness-mark-in` when its row mounts — scaled about
       its centre from 0.6 — so its rect is a shrunken box. The centre is
       where it will stand; the size is the layout's, which no transform moves. */
    const seen = node.getBoundingClientRect()
    const width = node.offsetWidth
    const height = node.offsetHeight
    if (width < 1 || height < 1) return null
    const rect = new DOMRect(seen.left + seen.width / 2 - width / 2, seen.top + seen.height / 2 - height / 2, width, height)
    return { rect, width, height }
  }
  const head = el.querySelector<HTMLElement>(".thought-head")
  if (!head) return null
  const hr = head.getBoundingClientRect()
  const size = Math.min(16, hr.height)
  if (hr.width < 1 || hr.height < 1) return null
  return {
    rect: new DOMRect(hr.left, hr.top + (hr.height - size) / 2, size, size),
    width: size,
    height: size,
  }
}

/**
 * Starts an arriving step at its mark and grows it to its own box: the row
 * begins as the glyph-sized point, clipped to it and slid onto its centre
 * line, and opens out to the full line or card while the layout height plays
 * from the mark's own — so the rows below are pushed by the edge, not jumped
 * by a whole row on the frame it mounts. Read once, in the commit that mounts
 * the row; `quiet()` is honoured (reduced motion, calm word), and a row that
 * travelled here (`data-rejoined`) or was uncovered whole (`data-revived`) is
 * left to the caller's own entrance.
 */
export function growFromMark(el: HTMLElement | null | undefined): void {
  if (!el || typeof el.animate !== "function") return
  if (el.hasAttribute("data-rejoined") || el.closest("[data-revived]")) return
  /* The box that opens is the row's own shape, not the wrapper holding it: a
     group's card, a step's line, a thought's surface — the thing that has to
     stay unclipped by its halo's bleed while it grows. */
  const box = el.querySelector<HTMLElement>(".step-group, .step, .thought-surface") ?? el
  if (opening.get(box)?.playState === "running") return
  if (quiet(box)) return
  const mark = markOf(box)
  if (!mark) return
  const rect = box.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return
  /* A box no taller than its own mark has nothing to open into (it mounted
     inside a collapsed ancestor, or the row is one line with no mark box) —
     playing a grow there would stretch a line into its own height. */
  if (rect.height <= mark.height + 1) return
  const at = mark.rect
  /* The mark sits where it will keep sitting, so only the box around it opens:
     clipped to the mark's rectangle and then released, while the layout height
     plays from the mark's own so the rows below follow the edge rather than
     jumping a whole row on this frame. Clip insets are against the animated
     border box, so the bottom stays at 0 and the animated height is the lower
     edge — which is what makes the clip's foot land on the growing edge. */
  const top = Math.max(0, at.top - rect.top)
  const left = Math.max(0, at.left - rect.left)
  const right = Math.max(0, rect.right - at.right)
  const r = Math.min(mark.width, mark.height) / 2
  opening.set(
    box,
    run(
      box,
      [
        { height: `${mark.height}px`, clipPath: `inset(${top}px ${right}px 0px ${left}px round ${r}px)` },
        { height: `${rect.height}px`, clipPath: "inset(0px 0px 0px 0px round 0px)" },
      ],
      MARK_GROW
    )
  )
}

/* ── The same row, somewhere else ──
   Regrouping remounts rows: a lone call becomes the first step of a run when a
   second arrives, a batch gets its frame, a view option (grouping, the tool
   layout, density) re-lays the whole transcript out. Each was a swap — the row
   gone from one place and risen again in another. A row leaving says where it
   stood; mounting again within a moment, it starts there and travels. */
const places = new Map<string, { el: Element; at: number }>()
const PLACE_TTL_MS = 400

/* No rect is read here, on purpose: a row leaving runs this inside the commit
   that removes it, between two DOM writes, and a measurement there is a forced
   layout per row — a transcript's worth of them whenever rows go dormant. What
   regrouping needs is only to know the row is not new. */
export function leavePlace(id: string, el: Element | null | undefined): void {
  if (!el) return
  const now = performance.now()
  if (places.size > 200) for (const [key, kept] of places) if (now - kept.at > PLACE_TTL_MS) places.delete(key)
  if (places.size <= 200) places.set(id, { el, at: now })
}

/** True when the row was somewhere else a moment ago: it is not arriving, so
    its entrances are taken back. */
export function takePlace(id: string, el: HTMLElement | null | undefined): boolean {
  if (places.size === 0 || !el) return false
  const kept = places.get(id)
  if (!kept) return false
  places.delete(id)
  /* The same node: an effect rehearsed (strict mode), not a row that moved. */
  if (kept.el === el || performance.now() - kept.at > PLACE_TTL_MS) return false
  for (const rise of el.closest(".harness-item-in")?.getAnimations() ?? []) rise.cancel()
  el.setAttribute("data-rejoined", "")
  return true
}

/* ── The same row, somewhere else: the travel ──
   `takePlace` only stops a regrouped row from arriving twice; the row still
   *jumped* — a note standing under a group is, one call later, a line inside
   that group's list, a step in and a header's height away, and a lone call that
   becomes a run's first step drops under a header that was not there. This is
   the other half: the row is found where it now stands and carried there from
   where it stood.

   Read at the transcript's level rather than per row, because a row leaving
   cannot afford to measure itself (see `leavePlace`). The live tail's rows are
   marked `[data-place]` with their item's id; every time the tail changes
   SHAPE (`tailShape`, transcript-rows — an item arriving, a call settling,
   never a token) their layout positions are read once, and an id whose element
   is not the element it was a shape ago has moved wrappers. Positions are
   `offsetTop` sums, not rects: layout only, so an entrance still translating
   the row — its own, or the one the old copy was mid-way through — is not read
   as distance. They do not move between two shapes either: a row's top is set
   by what is above it, and what is above the tail is settled.

   `translate`, so it composes with any transform an entrance left running,
   and composited, so the stream it happens in is not slowed by it. Bounded:
   a row that would travel further than a regroup can explain was displaced by
   something else (a fold opened above it), and is left where it is. */
const TRAVEL = { duration: 620, easing: EMPHASIZED_CSS } as const
const TRAVEL_MAX = 240
/** How many rows from the end are read: a regroup happens between the last row
    and the one above it, and the third is slack for a footer or a rule. */
const TRAVEL_ROWS = 3

function layoutPlace(el: HTMLElement, root: HTMLElement): { x: number; y: number } {
  let x = 0
  let y = 0
  let node: HTMLElement | null = el
  /* Up to the first offset parent that holds the whole transcript: both ends
     of a travel are read against the same ancestor, so where the walk stops
     cancels out of the difference. */
  while (node && !node.contains(root)) {
    x += node.offsetLeft
    y += node.offsetTop
    node = node.offsetParent as HTMLElement | null
  }
  return { x, y }
}

/* A grouping view option re-lays the whole transcript out, at rest as much as
   mid-turn, so that travel is not the tail's: every place on screen is read in
   the render that changes the option (where the DOM is still the old shape,
   as `useMarkMorph` does) and carried in the commit after it. Further
   bounded than the tail's, because a whole group's header can come or go above
   a row, and limited to what is near the viewport - nothing off screen is
   worth a measurement. */
const RELAYOUT_MAX = 640
const RELAYOUT_MARGIN = 200

type Placed = { el: HTMLElement; x: number; y: number; w: number; h: number }

function readOnScreen(scroller: HTMLElement, root: HTMLElement): { places: Map<string, Placed>; caps: Set<Element> } {
  const view = scroller.getBoundingClientRect()
  const near = (el: Element) => {
    const r = el.getBoundingClientRect()
    return r.bottom >= view.top - RELAYOUT_MARGIN && r.top <= view.bottom + RELAYOUT_MARGIN
  }
  const places = new Map<string, Placed>()
  for (const el of root.querySelectorAll<HTMLElement>("[data-place]")) {
    const id = el.dataset.place
    if (id && near(el)) places.set(id, { el, ...layoutPlace(el, root), w: el.offsetWidth, h: el.offsetHeight })
  }
  const caps = new Set<Element>()
  for (const cap of root.querySelectorAll(".step-group")) if (near(cap)) caps.add(cap)
  return { places, caps }
}

const CAP_IN = { duration: 620, easing: EMPHASIZED_CSS } as const

/**
 * A group that formed around rows already on screen: what is new is its
 * header, so the header grows in — its own height from nothing, fading up —
 * and the card's height follows from its contents, never on a clock of its
 * own. The rows travel into it (`carry`), and a step that just arrived opens
 * out of its mark (`growFromMark`).
 *
 * The card used to grow its height from the old footprint under a clip whose
 * bottom sat on that animated height. Its rows are laid out at their full
 * size the whole time, so the step that had just joined sat below the moving
 * edge — behind the card's border — and was cut off until the edge passed it.
 * Nothing here clips a row now.
 */
function capIn(cap: Element) {
  const head = cap.querySelector<HTMLElement>(":scope > [data-group-head]")
  if (!head || typeof head.animate !== "function") return
  const h = head.offsetHeight
  head.animate(
    [
      { height: "0px", opacity: 0, overflow: "hidden" },
      { height: `${h}px`, opacity: 1, overflow: "hidden" },
    ],
    CAP_IN
  )
}

/** The rows of a travel: the rise each mounted with is taken back (it is not
    arriving), and it is carried from where it stood. */
function carry(el: HTMLElement, dx: number, dy: number) {
  for (const rise of el.closest(".harness-item-in")?.getAnimations() ?? []) {
    if (rise instanceof CSSAnimation) rise.cancel()
  }
  el.setAttribute("data-rejoined", "")
  el.animate([{ translate: `${dx}px ${dy}px` }, { translate: "0px 0px" }], TRAVEL)
}

/** `scroller` is the transcript's viewport; its content (the element whose
    children are the rows) is found inside it. `layout` names the grouping
    view options: a change to it carries every row on screen to where the new
    grouping puts it (see `RELAYOUT_MAX`). */
export function useRegroupTravel(scroller: HTMLElement | null, shape: string, layout = ""): void {
  const places = React.useRef(new Map<string, { el: HTMLElement; x: number; y: number; w: number; h: number }>())
  const knownCaps = React.useRef(new WeakSet<Element>())
  const layoutWas = React.useRef(layout)
  const relayout = React.useRef<ReturnType<typeof readOnScreen> | null>(null)
  if (layoutWas.current !== layout) {
    layoutWas.current = layout
    const root = scroller?.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')
    relayout.current = scroller && root && !still(scroller) ? readOnScreen(scroller, root) : null
  }
  React.useLayoutEffect(() => {
    const before = relayout.current
    relayout.current = null
    const root = scroller?.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')
    if (!before || !scroller || !root || typeof root.animate !== "function" || document.visibilityState !== "visible") return
    const after = readOnScreen(scroller, root)
    for (const [id, here] of after.places) {
      const was = before.places.get(id)
      if (!was) continue
      const dx = was.x - here.x
      const dy = was.y - here.y
      if ((Math.abs(dx) < 1 && Math.abs(dy) < 1) || Math.abs(dx) > RELAYOUT_MAX || Math.abs(dy) > RELAYOUT_MAX) continue
      carry(here.el, dx, dy)
    }
    for (const cap of after.caps) if (!before.caps.has(cap)) capIn(cap)
    // Read once per option change, against the DOM that change produced.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout])
  React.useLayoutEffect(() => {
    const root = scroller?.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')
    /* An empty shape is a transcript nobody is writing: nothing regroups, and
       what was remembered is a turn old. */
    if (!root || shape === "") {
      places.current.clear()
      return
    }
    const before = places.current
    const after = new Map<string, { el: HTMLElement; x: number; y: number; w: number; h: number }>()
    /* A cap grows its header once, however many of its rows travelled. */
    const capped = new Set<Element>()
    const tail = Array.from(root.children).slice(-TRAVEL_ROWS)
    const marked = tail.flatMap((row) => Array.from(row.querySelectorAll<HTMLElement>("[data-place]")))
    const moving = typeof root.animate === "function" && document.visibilityState === "visible" && !still(scroller ?? root)
    for (const el of marked) {
      const id = el.dataset.place
      if (!id) continue
      const was = before.get(id)
      const here = layoutPlace(el, root)
      after.set(id, { el, ...here, w: el.offsetWidth, h: el.offsetHeight })
      if (!moving || !was || was.el === el) continue
      const dx = was.x - here.x
      const dy = was.y - here.y
      if ((Math.abs(dx) < 1 && Math.abs(dy) < 1) || Math.abs(dx) > TRAVEL_MAX || Math.abs(dy) > TRAVEL_MAX) continue
      carry(el, dx, dy)
      /* A lone call that just became a run's first step: the run's header is
         new over it, and grows in above it. */
      const cap = el.closest(".step-group")
      if (cap && !knownCaps.current.has(cap) && !capped.has(cap)) {
        capped.add(cap)
        capIn(cap)
      }
    }
    for (const row of tail) for (const cap of row.querySelectorAll(".step-group")) knownCaps.current.add(cap)
    places.current = after
  }, [scroller, shape])
}

/** A disclosure whose box opens out of a mark and closes back into it. Only a
    change is drawn: a box that mounts open (a default, a revived answer) and
    strict mode's second run of the effect both find `open` where it was. `off`
    is the caller's own reduced-motion answer, the one its height already obeys. */
export function useFoldMorph(
  open: boolean,
  box: React.RefObject<HTMLElement | null>,
  mark: () => Element | null | undefined,
  timing: { open: FoldTiming; close: FoldTiming },
  off = false
): void {
  const was = React.useRef(open)
  React.useLayoutEffect(() => {
    if (was.current === open) return
    was.current = open
    const at = off ? null : mark()
    if (open) unfoldFrom(box.current, at, timing.open)
    else foldInto(box.current, at, timing.close)
    // The mark and the timings are read when the box moves, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, off])
}

/* ── A group's chips are its steps ──
   Folded, a group wears one glyph per step in its header's ribbon, and each
   glyph *is* that step — opened, it flies to its row and is the row's own;
   folded again, the rows' glyphs fly back up into the header. The two ends name
   the step they stand for (`data-mark-chip` on a chip, `data-step-mark` on a
   row's mark), and are read in the render that flips the fold, where the DOM
   still shows what is leaving. */
const CHIP_MARK = "data-mark-chip"
const STEP_MARK = "data-step-mark"
/** As many as a header shows; past it the steps simply appear. */
const MAX_MARKS = 10
/** The arrivals a mark that only moved did not make. */
const ENTRANCES = new Set(["harness-mark-in", "harness-item-in", "harness-part-in", "harness-wipe-in"])

function marksIn(root: Element, attr: string): Map<string, HTMLElement> {
  const found = new Map<string, HTMLElement>()
  for (const el of root.querySelectorAll<HTMLElement>(`[${attr}]`)) {
    const key = el.getAttribute(attr)
    if (key && !found.has(key) && !inFlight(el)) found.set(key, el)
  }
  return found
}

/* In place, like a fold, and for the same reasons — plus one: a chip and its
   row's mark are the same glyph at the same size (run-chips.tsx), so nothing
   has to be copied, scaled or crossfaded, only moved. The mark that just mounted starts where its other
   self stood and travels home on a transform the compositor runs. */
export function useMarkMorph(
  root: React.RefObject<HTMLElement | null>,
  folded: boolean,
  timing: { open: FoldTiming; close: FoldTiming },
  off = false,
  /** `scale`: the two ends are different shapes (a run's segment and its
      step's tile), so the mark starts at the other's size as well as its
      place. `max`: how many fly; past it the rest simply appear. */
  options: { scale?: boolean; max?: number } = {}
): void {
  const { scale = false, max = MAX_MARKS } = options
  const was = React.useRef(folded)
  const kept = React.useRef<Map<string, DOMRect> | null>(null)
  /* The marks the last fold hid, held hidden until their list is gone. */
  const hidden = React.useRef<Animation[]>([])
  if (was.current !== folded) {
    was.current = folded
    kept.current = null
    /* A fold reopened before its list had left keeps the same rows: what hid
       their marks is taken back, or they would stay hidden for good. */
    for (const hide of hidden.current) hide.cancel()
    hidden.current = []
    const el = root.current
    if (el && !off && !quiet(el) && document.visibilityState === "visible") {
      const from = new Map<string, DOMRect>()
      for (const [key, mark] of marksIn(el, folded ? STEP_MARK : CHIP_MARK)) {
        if (from.size >= max) break
        const rect = mark.getBoundingClientRect()
        if (rect.width >= 1 && rect.bottom > 0 && rect.top < window.innerHeight) from.set(key, rect)
      }
      kept.current = from
    }
  }
  React.useLayoutEffect(() => {
    const from = kept.current
    kept.current = null
    const el = root.current
    if (!from || from.size === 0 || !el) return
    const clock = folded ? timing.close : timing.open
    const arriving = marksIn(el, folded ? CHIP_MARK : STEP_MARK)
    /* Every read, then every write. */
    const moves: { mark: HTMLElement; from: string; wash?: boolean }[] = []
    for (const [key, rect] of from) {
      const mark = arriving.get(key)
      const to = mark?.getBoundingClientRect()
      if (!mark || !to || to.width < 1 || to.height < 1) continue
      const place = `translate(${rect.left - to.left}px, ${rect.top - to.top}px)`
      /* A small thing standing in for a large one (a segment at its tile's
         size) is a slab of its own colour: it comes in as a wash and gathers. */
      const grown = scale && rect.width * rect.height > to.width * to.height * 4
      moves.push({
        mark,
        from: scale ? `${place} scale(${rect.width / to.width}, ${rect.height / to.height})` : place,
        wash: grown,
      })
    }
    /* The marks going out with the list: every one named for a step that
       flew, except the arrivals themselves. A ribbon's glyph carries both
       names (it is where an enclosing group's flight lands), so the header's
       own - first in the document - answered to the rows' name too, and the
       glyphs that had just landed were the ones hidden, for good. */
    const landing = new Set(arriving.values())
    const leaving: HTMLElement[] = []
    if (folded) {
      for (const mark of el.querySelectorAll<HTMLElement>(`[${STEP_MARK}]`)) {
        const key = mark.getAttribute(STEP_MARK)
        if (key && from.has(key) && !landing.has(mark) && !inFlight(mark)) leaving.push(mark)
      }
    }
    for (const { mark, from: start, wash } of moves) {
      /* It is not arriving: its own pop, and its row's rise, are taken back —
         by name, so a mark that is alive (a running segment's sweep, a live
         chip's breath) keeps the animation that says so. The pop may be on
         the slot the glyph stands in rather than on the glyph's own box. */
      for (const own of (mark.closest(".harness-mark-in") ?? mark).getAnimations()) if (ENTRANCES.has((own as CSSAnimation).animationName)) own.cancel()
      for (const rise of mark.closest(".harness-item-in")?.getAnimations() ?? []) rise.cancel()
      /* On the clock of the frame that first paints it, unlike a fold (`run`):
         a mark's landing place does not move with the height growing under
         it, and opening a run mounts its whole board — a flight back-dated to
         the commit had spent its fastest fifth before it was ever drawn. */
      mark.animate(
        [
          { transform: start, transformOrigin: "0 0", ...(wash ? { opacity: 0.14 } : null) },
          {
            transform: scale ? "translate(0px, 0px) scale(1, 1)" : "translate(0px, 0px)",
            transformOrigin: "0 0",
            ...(wash ? { opacity: 1 } : null),
          },
        ],
        clock
      )
    }
    /* The rows' own marks go out with the rail, and are not drawn twice — at
       once where the arrival is the same tile, and as a short fade where it is
       another shape taking the place over. */
    for (const mark of leaving) {
      hidden.current.push(
        mark.animate(scale ? [{ opacity: 1 }, { opacity: 0, offset: 0.45 }, { opacity: 0 }] : [{ opacity: 0 }, { opacity: 0 }], {
          duration: clock.duration,
          fill: "forwards",
        })
      )
    }
    // The timings are read when the marks move, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folded, off])
}

/** A ref for an element that may be where a flight lands. Asked once, when it
    mounts: a row that re-renders is not arriving. */
export function useMorphLanding<T extends HTMLElement>(name: MorphName, words?: string): React.RefObject<T | null> {
  const ref = React.useRef<T>(null)
  React.useLayoutEffect(() => {
    land(name, ref.current, words)
    // Mount only, on purpose: see above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return ref
}

/** The element just changed height (a box emptied by a send, filled by a
    pick): ease from the height it had instead of snapping. */
export function settleHeight(el: HTMLElement | null | undefined, from: number, duration: number = SETTLE_MS): void {
  if (!el || typeof el.animate !== "function") return
  const scope = scopeOf(el)
  if (!scope || still(scope)) return
  const to = el.offsetHeight
  if (Math.abs(to - from) < 4) return
  el.animate(
    [
      { height: `${from}px`, overflow: "hidden" },
      { height: `${to}px`, overflow: "hidden" },
    ],
    { duration, easing: EMPHASIZED, id: HEIGHT_ANIMATION_ID }
  )
}

/** How much a growing group may open per frame before the ease is skipped: a
    step hitching or a font landing is not the reveal growing. */
const GROW_MAX_STEP = 240
/** A growth larger than this is not a stream — a fold opened, a replay landed —
    and is taken as it is rather than played as half a second of opening. */
const GROW_MAX_TOTAL = 640
const GROW = { duration: 260, easing: EMPHASIZED } as const

/**
 * A box that grows while the agent is still writing: the turn status line's body,
 * where a rung change adds a row and its height arrives whole on one frame, so
 * everything under the line stepped; this plays the new height from the one it
 * had, on the same curve the rest of the app moves on. Transcript rows do not
 * glide — a step takes its height at once. Every self-animation is skipped —
 * `fill: "none"` — because the element is about to grow again and an animation
 * still holding its old end would pull it back.
 *
 * Bounded in both directions: a step past `GROW_MAX_STEP` is a hitch (a font, a
 * measurer, a tab returning) and taken as it is, and a growth past
 * `GROW_MAX_TOTAL` is a fold opening or a replay landing rather than a reveal.
 * Reduced motion, the reader's Calm motion and an element outside a scope
 * (drawn where no thread is) all settle instantly.
 *
 * `offsetHeight` is the animated value while an animation runs, so a row of
 * frames mid-glide would read as growth and the hook would chase its own tail:
 * a frame that lands while one of its animations is running is a frame of that
 * animation, and only re-baselines the height it started from.
 */
/**
 * Whether something inside this box is already animating the height it would be
 * gliding — a thought's own fold, for one — so gliding the box as well does not
 * play one movement twice, off two clocks, which reads as lag.
 */
function heightBusy(el: HTMLElement, own?: Animation | null): Animation[] {
  const busy: Animation[] = []
  for (const animation of el.getAnimations({ subtree: true })) {
    if (animation === own || animation.playState !== "running") continue
    if (animation instanceof CSSTransition) {
      if (animation.transitionProperty === "height") busy.push(animation)
      continue
    }
    const effect = animation.effect
    if (!(effect instanceof KeyframeEffect)) continue
    if (effect.getKeyframes().some((frame) => (frame as Keyframe).height !== undefined)) busy.push(animation)
  }
  return busy
}

export function useGrowGlide(
  ref: React.RefObject<HTMLElement | null>,
  live: boolean,
  motionKey?: unknown,
  duration: number = GROW.duration
): void {
  const height = React.useRef<number | null>(null)
  const glide = React.useRef<Animation | null>(null)
  React.useLayoutEffect(() => {
    const el = ref.current
    /* A settled row never glides, so it reads nothing and watches nothing.
       Reading `offsetHeight` here, in a layout effect, forced a synchronous
       layout of the whole transcript once per mounted row - 1.6s of a 3.8s
       load on a long thread - for a baseline only a live row ever uses. */
    if (!live || !el || typeof el.animate !== "function") return
    height.current = null
    /* Set while something inside is animating its own height: every reading
       until it ends is a frame of that movement, and the size it ends on is
       read once, when it finishes, as the new baseline. */
    let settling: Promise<unknown> | null = null
    /* The baseline is the observer's first answer, delivered after layout
       rather than forcing one, and every size is the entry's border box
       (what `offsetHeight` would say, animated value included). */
    const read = (entries: ResizeObserverEntry[]) => {
      if (glide.current && glide.current.playState === "running") return
      glide.current = null
      const entry = entries[entries.length - 1]
      const next = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height
      const had = height.current
      height.current = next
      if (had === null) return
      /* A descendant moving its own height is already playing this growth;
         gliding the box as well plays it twice. Its frames are baselines, and
         the size it ends on is read when it finishes, never as growth. */
      const busy = heightBusy(el)
      if (busy.length > 0 && !settling) {
        const wait = Promise.all(busy.map((animation) => animation.finished.catch(() => undefined)))
        settling = wait
        void wait.then(() => {
          if (settling !== wait) return
          settling = null
          if (el.isConnected) height.current = el.offsetHeight
        })
      }
      if (settling) return
      const grew = next - had
      if (grew < 2 || grew > GROW_MAX_STEP || grew > GROW_MAX_TOTAL) return
      const scope = scopeOf(el)
      if (!scope || still(scope)) return
      /* `fill: "none"`: the element is about to grow again, and an animation
         still holding its old end would pull it back on that frame. Clipped by
         `clip-path`, keeping the sides' and top's bleed. */
      const clip = "inset(-8px -8px 0 -8px)"
      glide.current = el.animate(
        [
          { height: `${had}px`, clipPath: clip },
          { height: `${next}px`, clipPath: clip },
        ],
        { duration, easing: GROW.easing, fill: "none" }
      )
    }
    const observer = new ResizeObserver(read)
    observer.observe(el)
    return () => {
      observer.disconnect()
      glide.current?.cancel()
    }
  }, [ref, live, motionKey, duration])
}

/**
 * A transcript row's box following its content's height, so a row that gains
 * or loses lines moves the rows below by an ease rather than a step.
 *
 * Followed, not animated: each frame the box's height moves toward the
 * content's current height on a critically damped spring (`duration` to
 * settle), keeping its speed when the target moves. A from-to animation is pinned to the target it was
 * started with, and a live row's content keeps moving under it — a call's
 * result landing, a step inside a nested group opening out of its mark, output
 * streaming a line every 200ms — so every such glide ended in a snap to
 * wherever the content had got to. A follower has no stale target; nested
 * followers simply compose, each easing toward a child that is easing too.
 *
 * The content is the box's first child, whose size the box's own height never
 * moves; the box takes an inline height only while it is catching up, and
 * gives it back (`auto`) the moment it arrives. Only while `live`; reduced
 * motion, Calm motion and a jump past `GROW_MAX_TOTAL` (a replay, a fold of a
 * whole list) take the new height at once.
 */
export function useHeightFollow(ref: React.RefObject<HTMLElement | null>, live: boolean, duration: number): void {
  React.useLayoutEffect(() => {
    const el = ref.current
    if (!live || !el) return
    const childOf = () => (el.firstElementChild as HTMLElement | null) ?? null
    let watched = childOf()
    if (!watched) return
    /* What the box adds round its child, taken at the first answer. */
    let pad = 0
    let target: number | null = null
    let current = 0
    let raf = 0
    let last = 0
    /* A critically damped spring (px/ms): it leaves at rest, gathers speed and
       settles without overshoot, so even a whole result landing reads as the
       box easing open — an exponential approach took its largest step on the
       very first frame. Within a percent of the distance at `duration`. */
    let velocity = 0
    const omega = 6.6 / duration
    const release = () => {
      el.style.removeProperty("height")
      el.style.removeProperty("clip-path")
    }
    const hold = () => {
      el.style.height = `${current}px`
      /* The bottom is cut at the height being followed (content still to be
         uncovered, or space being given back); the sides and the top keep
         the widest bleed a row draws (a parallel group's wash, a card's ring). */
      el.style.clipPath = "inset(-8px -8px 0 -8px)"
    }
    const frame = (now: number) => {
      raf = 0
      if (target === null) return
      let dt = last === 0 ? 16 : Math.min(64, now - last)
      last = now
      /* Substeps keep the integration stable through a long frame. */
      while (dt > 0) {
        const h = Math.min(8, dt)
        dt -= h
        velocity += (-omega * omega * (current - target) - 2 * omega * velocity) * h
        current += velocity * h
      }
      if (Math.abs(target - current) < 0.5 && Math.abs(velocity) < 0.005) {
        current = target
        velocity = 0
        last = 0
        release()
        return
      }
      hold()
      raf = requestAnimationFrame(frame)
    }
    const read = (entries: ResizeObserverEntry[]) => {
      /* The row inside was replaced (a step remounting as another shape): a
         detached node's last answer is 0. Watch the new one, from its first. */
      if (!watched || !watched.isConnected || watched.parentElement !== el) {
        if (watched) observer.unobserve(watched)
        watched = childOf()
        if (watched) observer.observe(watched)
        return
      }
      const entry = entries[entries.length - 1]
      const size = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height
      if (size < 1) return
      if (target === null) {
        pad = Math.max(0, el.offsetHeight - size)
        target = current = size + pad
        return
      }
      target = size + pad
      /* The row inside is playing its own height (opening out of its mark, a
         fold): that is already the ease. Following it as well lagged a second
         time behind it, and the box's bottom cut its last pixels — the step
         sank behind the card's border. Pass straight through until it ends. */
      if (heightBusy(el).length > 0) {
        if (raf !== 0) cancelAnimationFrame(raf)
        raf = 0
        current = target
        velocity = 0
        last = 0
        release()
        return
      }
      if (raf !== 0) return
      const moved = Math.abs(target - current)
      if (moved < 2) {
        current = target
        velocity = 0
        return
      }
      if (moved > GROW_MAX_TOTAL || quiet(el) || document.visibilityState !== "visible") {
        current = target
        velocity = 0
        release()
        return
      }
      /* Read after layout and before paint: the box is held at where it was
         in this same frame, so the new height is never painted whole first. */
      hold()
      last = 0
      raf = requestAnimationFrame(frame)
    }
    const observer = new ResizeObserver(read)
    observer.observe(watched)
    return () => {
      observer.disconnect()
      if (raf !== 0) cancelAnimationFrame(raf)
      release()
    }
  }, [ref, live, duration])
}

/** Whether a row of this kind arrives as a step — landing with the newest-row
    wash rather than just rising: the work rows, where a line is a thing the
    reader is watching land. A user message lands through its own morph and an
    answer grows as it streams, so neither is one (`harness-row-arrive`).
    Shared by every transcript, so the thread, a helper conversation and the
    transcript inspector cannot disagree about which rows are steps. */
export function arrivesIn(kind: Row["kind"]): boolean {
  return kind === "tool" || kind === "thought" || kind === "run" || kind === "tool-group" || kind === "script"
}

/** The entrance classes a freshly arrived row wears. Undefined when it is not
    news (a replay, a row that only moved), so nothing replays what the reader
    has already read. */
export function arrivalClass(arriving: boolean, step: boolean): string | undefined {
  if (!arriving) return undefined
  return step ? "harness-item-in harness-row-arrive" : "harness-item-in"
}

/** The element just moved by a layout change (the centred composer docking):
    start it where it was and let it travel. A `transform`, so it never fights
    a `translate` the element already rides (the keyboard lift). */
export function glide(el: HTMLElement | null | undefined, dx: number, dy: number): void {
  if (!el || typeof el.animate !== "function") return
  if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return
  const scope = scopeOf(el)
  if (!scope || still(scope)) return
  el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
    duration: FLIGHT_MS,
    easing: EMPHASIZED,
  })
}
