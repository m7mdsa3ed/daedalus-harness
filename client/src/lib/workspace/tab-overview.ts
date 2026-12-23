/* ── The phone's tab overview, as state ──
   One store for the surface `workspace/tab-overview.tsx` draws, driven from two
   places: the strip's downward drag (`useTabSwipe`, dock-surface.tsx), which
   moves the progress with the finger so the overview grows out of the tab as
   it is pulled, and "All tabs" in the tab's own menu (`panel-tab.tsx`), which opens it outright.

   Two channels, because they move at different rates:
   - **The state** (`useTabOverview`) is what React draws: which group, where it
     grows from, and the phase. It changes a handful of times per open.
   - **The progress** (`subscribeOverviewProgress`) is 0 (the tab in the strip)
     .. 1 (the whole screen), and it changes every frame. React never sees it:
     the surface writes it to the DOM itself. Routing it through React was a
     render of the whole overview per pointer move, and that was the lag.

   A finger sets the progress directly. Let go, and a spring carries it to 0 or
   1 starting from the finger's own speed, so the motion continues the gesture
   instead of restarting a fixed curve; a tap runs the same spring from rest. */
import * as React from "react"

import { OVERVIEW_DRAG_PX } from "@/lib/workspace/overview-shape"

/** Where the overview grows from and shrinks back into, in viewport px: the
    strip's tab (the one tab a phone's strip shows), or the strip where it has
    none. `strip` is kept so the surface can find the tab itself — the tab in
    front changes under an open overview, and the box folds back into the new one. */
export type OverviewOrigin = { top: number; left: number; width: number; height: number; strip?: Element | null }

export type OverviewPhase =
  /** A finger owns the progress. */
  | "dragging"
  /** Springing open, or resting open. */
  | "open"
  /** Springing back into the strip; unmounts when it lands. */
  | "closing"

export type TabOverviewState = {
  /** The dock group whose tabs are shown; null when nothing is shown. */
  group: string | null
  phase: OverviewPhase
  /** The spring has come to rest at 1: the surface may take focus. */
  settled: boolean
  origin: OverviewOrigin | null
}

/** Released past this, or flicked, the overview opens; short of it, it goes back. */
const COMMIT = 0.35
/** px/ms: a release this fast commits whatever the distance. */
const FLICK = 0.5

/* Critically damped (damping = 2 * sqrt(stiffness)): the fastest arrival with
   no overshoot, so the clip never swings past the screen or the strip. Closing
   is a little stiffer; folding away should be quicker than arriving. */
const OPEN_SPRING = { stiffness: 340, damping: 2 * Math.sqrt(340) }
const CLOSE_SPRING = { stiffness: 440, damping: 2 * Math.sqrt(440) }

const CLOSED: TabOverviewState = { group: null, phase: "closing", settled: false, origin: null }

let state: TabOverviewState = CLOSED
const listeners = new Set<() => void>()

function set(next: TabOverviewState) {
  if (
    next.group === state.group &&
    next.phase === state.phase &&
    next.settled === state.settled &&
    next.origin === state.origin
  )
    return
  state = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useTabOverview(): TabOverviewState {
  return React.useSyncExternalStore(subscribe, () => state, () => CLOSED)
}

/* ── The progress channel ── */

let progress = 0
const progressListeners = new Set<(p: number) => void>()

function setProgress(p: number) {
  progress = p
  for (const listener of progressListeners) listener(p)
}

/** Called with the progress now and on every change; returns the unsubscribe. */
export function subscribeOverviewProgress(listener: (p: number) => void) {
  progressListeners.add(listener)
  listener(progress)
  return () => {
    progressListeners.delete(listener)
  }
}

/** The tab a strip shows as the one in front: the box the overview is. */
export function activeTabOf(strip: Element | null | undefined): HTMLElement | null {
  return strip?.querySelector<HTMLElement>(".dv-tab.dv-active-tab .dock-tab") ?? null
}

export function originOf(strip: Element | null | undefined): OverviewOrigin | null {
  if (!strip) return null
  const tab = activeTabOf(strip)?.getBoundingClientRect()
  const r = tab && tab.width >= 1 && tab.height >= 1 ? tab : strip.getBoundingClientRect()
  return { top: r.top, left: r.left, width: r.width, height: r.height, strip }
}

const clamp = (n: number) => Math.min(1, Math.max(0, n))
const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches

/* ── The spring ── */

let frame = 0
let dragFrame = 0
let pendingDragProgress = 0

function stopSpring() {
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  if (dragFrame) cancelAnimationFrame(dragFrame)
  dragFrame = 0
}

/** Carry the progress to `target`, starting at `velocity` (progress per
    second), and call `done` once it rests there. */
function springTo(target: 0 | 1, velocity: number, done: () => void) {
  stopSpring()
  if (reducedMotion()) {
    setProgress(target)
    done()
    return
  }
  const { stiffness, damping } = target === 1 ? OPEN_SPRING : CLOSE_SPRING
  let x = progress
  let v = velocity
  let last = 0
  const step = (now: number) => {
    /* Clamped frame time: a dropped frame (or a backgrounded tab) must not
       launch the integration across the screen in one step. */
    const dt = last ? Math.min(0.032, (now - last) / 1000) : 1 / 60
    last = now
    // Two half steps of semi-implicit Euler per frame keep a stiff spring stable.
    for (let i = 0; i < 2; i++) {
      const h = dt / 2
      v += (-stiffness * (x - target) - damping * v) * h
      x += v * h
    }
    /* Closer than it looks: the last of the pull moves the box ten times as far
       as the first, and a landing 3px short was a step. */
    if (Math.abs(x - target) < 0.0004 && Math.abs(v) < 0.02) {
      frame = 0
      setProgress(target)
      done()
      return
    }
    setProgress(clamp(x))
    frame = requestAnimationFrame(step)
  }
  frame = requestAnimationFrame(step)
}

/** px/ms of finger travel along the open direction, as progress per second. */
const toProgressVelocity = (pxPerMs: number) =>
  Number.isFinite(pxPerMs) ? (pxPerMs * 1000) / OVERVIEW_DRAG_PX : 0

function openSpring(velocity: number) {
  set({ ...state, phase: "open", settled: false })
  springTo(1, velocity, () => {
    if (state.group && state.phase === "open") set({ ...state, settled: true })
  })
}

/** A finger is moving the overview: open (`from` 0) or shut (`from` 1). */
export function dragTabOverview(group: string, next: number, origin?: OverviewOrigin | null) {
  if (frame) {
    cancelAnimationFrame(frame)
    frame = 0
  }
  set({ group, phase: "dragging", settled: false, origin: origin ?? state.origin })
  pendingDragProgress = clamp(next)
  if (!dragFrame) {
    dragFrame = requestAnimationFrame(() => {
      dragFrame = 0
      setProgress(pendingDragProgress)
    })
  }
}

/** The finger lifted. `velocity` is px/ms along the drag's own direction
    (positive = towards open). Returns whether the overview ends open. */
export function releaseTabOverview(velocity = 0): boolean {
  if (!state.group) return false
  const open = velocity > FLICK || (velocity > -FLICK && progress >= COMMIT)
  /* The spring starts at the finger's speed only when that speed points where
     it is going; a flick against the decision starts it from rest. */
  const v = toProgressVelocity(velocity)
  if (open) openSpring(Math.max(0, v))
  else closeWith(Math.min(0, v))
  return open
}

/** Opened by a tap: mounted folded into the strip, then sprung open from rest,
    so a tap draws the same morph a drag does. */
export function openTabOverview(group: string, origin: OverviewOrigin | null) {
  stopSpring()
  setProgress(0)
  set({ group, phase: "open", settled: false, origin })
  openSpring(0)
}

function closeWith(velocity: number) {
  set({ ...state, phase: "closing", settled: false })
  springTo(0, velocity, settledTabOverview)
}

/** Spring back into the strip, then unmount. */
export function closeTabOverview() {
  if (!state.group || state.phase === "closing") return
  closeWith(0)
}

/** The close has finished drawing: unmount. */
export function settledTabOverview() {
  if (state.phase !== "closing") return
  stopSpring()
  setProgress(0)
  set(CLOSED)
}
