/* ── The tab in front, travelling ──
   Selecting another tab of a strip moves the raised slab to it instead of
   taking it off one tab and putting it on the next (client-rust's dock).

   The strip is dockview's DOM, so nothing of ours stands in it at rest: the slab
   is put in for the journey and taken out when it lands, and the tab it lands on
   wears its own ground (`.dock-tab[data-active]`, index.css) before and after.
   While it is on its way that tab is `data-arriving` and drawn as one at rest.

   The slab passes over the tabs' grounds and under their words (`.dock-tab-slab`),
   because a resting tab's ground is opaque.

   It stays inside one strip: a tab put in front in another group has its ground
   at once. And it is gone the moment dockview starts moving tabs. A dragged tab
   is collapsed to nothing and its neighbours slide, and a slab chasing either is
   a second, wrong answer to where the tab is. */
import * as React from "react"

import { slab } from "@/lib/glide-slab"

/** A tab that stopped being in front longer ago than this did not hand over to
    the one that is now. A new tab's face can mount a frame or two late. */
const HANDOVER_MS = 200

/** What dockview puts on a tab it is moving: in the hand, or making room. */
const MOVING = ".dv-tab--dragging, .dv-tab--shifting"

let left: { chip: HTMLElement; strip: HTMLElement; at: number } | null = null

const slabs = new WeakMap<HTMLElement, ReturnType<typeof slab>>()

const stripOf = (chip: HTMLElement) => chip.closest<HTMLElement>(".dv-tabs-container")

function slabIn(strip: HTMLElement) {
  const known = slabs.get(strip)
  if (known) return known
  const ground = strip.ownerDocument.createElement("span")
  ground.className = "dock-tab-slab"
  ground.setAttribute("aria-hidden", "true")
  const made = slab(strip, ground, {
    borrow: (chip, on) => {
      chip.toggleAttribute("data-arriving", on)
      /* Last in the strip: `.dv-tab:first-child` and `+` are about tabs. */
      if (on) strip.append(ground)
    },
    holds: (chip) => chip.hasAttribute("data-active") && stripOf(chip) === strip && !strip.querySelector(MOVING),
    landed: () => {
      made.vanish()
      ground.remove()
    },
  })
  slabs.set(strip, made)
  return made
}

function arrive(chip: HTMLElement) {
  const from = left
  left = null
  const strip = stripOf(chip)
  if (!strip || !from || from.strip !== strip || from.chip === chip) return
  if (performance.now() - from.at > HANDOVER_MS) return
  /* A phone draws one tab: there is nowhere to come from. */
  if (!from.chip.offsetParent || strip.querySelector(MOVING)) return
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
  slabIn(strip).to(chip, from.chip)
}

/** `ref` is the tab's `.dock-tab`. Layout effects, because React runs every
    cleanup of a commit before its first effect: the tab that was in front has
    said so by the time the next one asks, and both before a paint. */
export function useTabGlide(ref: React.RefObject<HTMLElement | null>, active: boolean) {
  React.useLayoutEffect(() => {
    const chip = ref.current
    if (!active || !chip) return
    arrive(chip)
    return () => {
      const strip = stripOf(chip)
      left = strip && { chip, strip, at: performance.now() }
    }
  }, [ref, active])
}
