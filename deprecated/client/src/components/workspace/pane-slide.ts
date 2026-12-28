/* ── A pane opens beside the transcript ──
   The size of its group is one number on the spring, from nothing to what it was
   given and back to nothing (client-rust's split), so the transcript makes room
   for it instead of being cut to its new width in one frame. Asked to close while
   it is still opening, or the other way round, it turns round where it is.

   What the pane holds is laid out at its full size all the way and uncovered by
   the edge: a list squeezed through every width would wrap at each, and a
   terminal would tell its shell a new size sixty times a second. */
import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from "dockview-react"

import { type Moving, SLIDE, resting, step } from "@/lib/glide"

/** By the clock, as the sidebar's (`lib/column-slide.ts`). */
const MAX_FRAME_S = 0.12

interface Slide {
  m: Moving
  full: number
  closed: (() => void) | null
  finish: () => void
}
const slides = new Map<DockviewGroupPanel, Slide>()

const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

/** Along which side a group gives its room back: the nearest split it shares. */
function axisOf(group: DockviewGroupPanel): "width" | "height" | null {
  for (let at = group.element.closest(".dv-view"); at; at = at.parentElement?.closest(".dv-view") ?? null) {
    const views = at.parentElement
    if (views && views.children.length > 1)
      return views.closest(".dv-split-view-container")?.classList.contains("dv-horizontal") ? "width" : "height"
  }
  return null
}

function slide(group: DockviewGroupPanel, from: number | null, closed: (() => void) | null): boolean {
  const known = slides.get(group)
  if (known) {
    known.closed = closed
    known.m.to = closed ? 0 : known.full
    return true
  }
  const axis = axisOf(group)
  if (!axis || group.api.location.type !== "grid" || calm() || document.visibilityState !== "visible") return false
  if (group.element.getClientRects().length === 0) return false
  const full = group.api[axis]
  if (full < 1) return false

  const limit = axis === "width" ? "minimumWidth" : "minimumHeight"
  const min = axis === "width" ? "minWidth" : "minHeight"
  const least = group[limit]
  const content = group.activePanel?.view.content.element
  const held = [content, group.element.querySelector<HTMLElement>(":scope > .dv-tabs-and-actions-container")]
  const clipped = [content?.parentElement, group.element]
  group.api.setConstraints({ [limit]: 0 })
  /* A strip keeps its own height; only a width would squeeze it. */
  for (const el of axis === "width" ? held : held.slice(0, 1)) if (el) el.style[min] = `${axis === "width" ? full : (content?.offsetHeight ?? full)}px`
  const overflow = clipped.map((el) => el?.style.overflow ?? "")
  for (const el of clipped) if (el) el.style.overflow = "clip"

  const m: Moving = { at: from ?? full, to: closed ? 0 : full, speed: 0 }
  /* Never nothing at all: a group with no size is one dockview takes for hidden. */
  const draw = () => group.api.setSize({ [axis]: Math.max(1, m.at) })
  let frame = 0
  let last = 0
  const run: Slide = {
    m,
    full,
    closed,
    finish: () => {
      cancelAnimationFrame(frame)
      slides.delete(group)
      for (const el of held) if (el) el.style[min] = ""
      clipped.forEach((el, n) => el && (el.style.overflow = overflow[n]!))
      const done = run.closed
      if (!done) group.api.setSize({ [axis]: full })
      group.api.setConstraints({ [limit]: least })
      done?.()
    },
  }
  const tick = (now: number) => {
    step(m, last ? Math.min((now - last) / 1000, MAX_FRAME_S) : 0, SLIDE, 0.25)
    last = now
    if (resting(m)) return run.finish()
    draw()
    frame = requestAnimationFrame(tick)
  }
  slides.set(group, run)
  draw()
  frame = requestAnimationFrame(tick)
  return true
}

/** The panel has just been put in, in a group of its own. */
export function slideIn(panel: IDockviewPanel): void {
  if (panel.group.panels.length === 1) slide(panel.group, 0, null)
}

/** It was asked for again: if it was on its way out, it comes back. */
export function slideBack(panel: IDockviewPanel): void {
  if (slides.has(panel.group)) slide(panel.group, null, null)
}

/** Take the panel out, its room given back first when it is alone in its group. */
export function slideOut(api: DockviewApi, panel: IDockviewPanel): void {
  const remove = () => {
    if (api.getPanel(panel.id)) api.removePanel(panel)
  }
  if (panel.group.panels.length > 1 || api.hasMaximizedGroup() || !slide(panel.group, null, remove)) remove()
}

/** Everything still moving in `api` is where it was going. */
export function landPanes(api: DockviewApi): void {
  for (const group of api.groups) slides.get(group)?.finish()
}
