/* ── The phone's tab overview, as state ──
   One store for the surface `workspace/tab-overview.tsx` draws, driven from two
   places: the strip's downward drag (`useTabSwipe`, dock-surface.tsx), which
   moves `progress` with the finger so the overview grows out of the tab as it
   is pulled, and the strip's tab-count button, which opens it outright.

   `progress` is 0 (the tab in the strip) .. 1 (the whole screen). `dragging`
   says a finger owns it — the surface follows without easing; otherwise it
   eases to wherever `progress` was set. `closing` is the ease back to 0, kept
   apart from closed so the surface stays mounted until it has landed in the
   strip again. */
import * as React from "react"

/** Where the overview grows from and shrinks back into: the strip, in
    viewport px. */
export type OverviewOrigin = { top: number; left: number; width: number; height: number }

export type TabOverviewState = {
  /** The dock group whose tabs are shown; null when nothing is shown. */
  group: string | null
  progress: number
  dragging: boolean
  closing: boolean
  origin: OverviewOrigin | null
}

/** Finger travel that takes the overview from 0 to 1, px. */
export const OVERVIEW_DRAG_PX = 220
/** Released past this, or flicked, the overview opens; short of it, it goes back. */
const COMMIT = 0.35
/** px/ms: a release this fast commits whatever the distance. */
const FLICK = 0.5

const CLOSED: TabOverviewState = { group: null, progress: 0, dragging: false, closing: false, origin: null }

let state: TabOverviewState = CLOSED
const listeners = new Set<() => void>()

function set(next: TabOverviewState) {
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

export function originOf(el: Element | null | undefined): OverviewOrigin | null {
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { top: r.top, left: r.left, width: r.width, height: r.height }
}

const clamp = (n: number) => Math.min(1, Math.max(0, n))

/** A finger is moving the overview: open (`from` 0) or shut (`from` 1). */
export function dragTabOverview(group: string, progress: number, origin?: OverviewOrigin | null) {
  set({
    group,
    progress: clamp(progress),
    dragging: true,
    closing: false,
    origin: origin ?? state.origin,
  })
}

/** The finger lifted. `velocity` is px/ms along the drag's own direction
    (positive = towards open). Returns whether the overview ends open. */
export function releaseTabOverview(velocity = 0): boolean {
  if (!state.group) return false
  const open = velocity > FLICK || (velocity > -FLICK && state.progress >= COMMIT)
  if (open) set({ ...state, progress: 1, dragging: false, closing: false })
  else closeTabOverview()
  return open
}

/** Opened by a tap: mounted folded into the strip, then eased open on the
    next frame, so a tap draws the same morph a drag does. */
export function openTabOverview(group: string, origin: OverviewOrigin | null) {
  set({ group, progress: 0, dragging: false, closing: false, origin })
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (state.group === group && !state.dragging && !state.closing) set({ ...state, progress: 1 })
    })
  )
}

/** Ease back into the strip; the surface calls `settledTabOverview` once it
    has landed. */
export function closeTabOverview() {
  if (!state.group || state.closing) return
  set({ ...state, progress: 0, dragging: false, closing: true })
}

/** The close has finished drawing: unmount. */
export function settledTabOverview() {
  if (state.closing) set(CLOSED)
}
