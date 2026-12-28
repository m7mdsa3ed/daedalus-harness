/* ── Glider ── one highlight shared by a run of rows.

   The pointer moves from row to row and the ground under it travels, its front
   edge first, instead of one row's background going out and the next one's
   coming on (client-rust's `Glider`, the same spring).

   Put one in the box the rows are in (`relative isolate`; it stands at
   `-z-1`), and have the rows read their ground through a variable, so a row the
   highlight is standing on can give its own up:

     hover:bg-[var(--row-ground,var(--muted))]
     data-active:bg-[var(--row-ground-on,var(--sidebar-accent))]

   **A row's own background is the default, and the highlight borrows one row at
   a time.** Nothing is switched off for the list as a whole, so a row it cannot
   reach (on touch, gone from the page) looks as it always did.

   Rows in a scroller of their own (a picker's list under its search box) have a
   highlight of their own, put in that scroller the first time one is pointed at:
   it scrolls with them and is clipped with them, and nothing here follows a
   scroll by hand.

   `active` is the row that is *on*, and it is only borrowed for the length of
   the journey: at rest the selected row wears its own ground, which no change
   of layout can leave behind.

   No React state: a pointer crossing a list is a frame loop over one element
   and never a render. It rests when nothing moves. */
import * as React from "react"

import { boxOf, slab } from "@/lib/glide-slab"
import { cn } from "@/lib/utils"

/** A row gives up its own ground through a variable its classes read. */
const through = (variable: string, ground: HTMLElement) => (row: HTMLElement, on: boolean) => {
  if (!on) return void row.style.removeProperty(variable)
  row.style.setProperty(variable, "transparent")
  ground.dataset.tone = row.dataset.variant ?? ""
}

const GROUND =
  "pointer-events-none absolute top-0 left-0 -z-1 h-0 w-0 opacity-0 [contain:strict] data-[tone=destructive]:bg-destructive/10"

export function Glider({
  rows,
  active,
  className,
}: {
  /** Which elements in the box are rows. */
  rows: string
  /** Which of them is on, marked by `data-active`. Left out, only the hover travels. */
  active?: string
  /** The ground's fill and radius: the rows' own. */
  className?: string
}) {
  const over = React.useRef<HTMLSpanElement>(null)
  const chosen = React.useRef<HTMLSpanElement>(null)

  React.useEffect(() => {
    const ground = over.current
    const box = ground?.parentElement
    if (!ground || !box) return
    const made = new Map<HTMLElement, { hover: ReturnType<typeof slab>; ground: HTMLElement }>()
    const hoverIn = (at: HTMLElement) => {
      const known = made.get(at)
      if (known) return known.hover
      let own: HTMLElement = ground
      if (at !== box) {
        own = ground.cloneNode() as HTMLElement
        own.removeAttribute("style")
        /* What it needs of the box it stands in, as the caller gives `box`. */
        if (getComputedStyle(at).position === "static") at.style.position = "relative"
        at.style.isolation = "isolate"
        at.append(own)
      }
      const hover = slab(at, own, { borrow: through("--row-ground", own) })
      made.set(at, { hover, ground: own })
      return hover
    }
    let hover = hoverIn(box)
    /* The row it stands on, and the list that row is in: a view pushed over it,
       a row added above it. Moving under a still pointer is the browser's own
       `pointerover`. */
    const resized = new ResizeObserver(() => hover.on && hover.wake())
    const watch = (el: HTMLElement | null) => {
      resized.disconnect()
      if (!el) return
      resized.observe(el)
      if (el.parentElement) resized.observe(el.parentElement)
    }
    const go = (el: HTMLElement | null) => {
      if (el === hover.on) return
      const next = el ? hoverIn(boxOf(el, box)) : hover
      if (next !== hover) hover.leave()
      hover = next
      if (el) hover.to(el)
      else hover.leave()
      watch(hover.on)
    }
    const rowOf = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>(rows) : null
    const onOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return
      const row = rowOf(event.target)
      /* The row that is on already has a ground. */
      go(row && !row.hasAttribute("data-active") ? row : null)
    }
    const onLeave = () => go(null)
    const onFocus = (event: FocusEvent) => {
      const row = rowOf(event.target)
      if (row?.matches(":focus-visible") && !row.hasAttribute("data-active")) go(row)
    }
    const onBlur = (event: FocusEvent) => {
      if (hover.on && hover.on === rowOf(event.target) && !hover.on.matches(":hover")) go(null)
    }
    box.addEventListener("pointerover", onOver)
    box.addEventListener("pointerleave", onLeave)
    box.addEventListener("focusin", onFocus)
    box.addEventListener("focusout", onBlur)
    return () => {
      box.removeEventListener("pointerover", onOver)
      box.removeEventListener("pointerleave", onLeave)
      box.removeEventListener("focusin", onFocus)
      box.removeEventListener("focusout", onBlur)
      resized.disconnect()
      for (const [at, own] of made) {
        own.hover.stop()
        if (at !== box) own.ground.remove()
      }
    }
  }, [rows])

  React.useEffect(() => {
    const ground = chosen.current
    const box = ground?.parentElement
    if (!active || !ground || !box) return
    const travel = slab(box, ground, {
      borrow: through("--row-ground-on", ground),
      landed: () => travel.vanish(),
    })
    /* One row on, before and after: with two (a thread pinned and listed) there
       is no saying which of them went where. */
    const only = () => {
      const found = box.querySelectorAll<HTMLElement>(active)
      return found.length === 1 ? found[0]! : null
    }
    let was = only()
    const changed = new MutationObserver(() => {
      const now = only()
      if (now === was) return
      const from = was
      was = now
      if (now && from?.isConnected) travel.to(now, from)
      else travel.vanish()
    })
    changed.observe(box, { subtree: true, attributes: true, attributeFilter: ["data-active"] })
    return () => {
      changed.disconnect()
      travel.stop()
    }
  }, [active])

  return (
    <>
      <span ref={over} aria-hidden data-slot="glider" className={cn(GROUND, className)} />
      {active && <span ref={chosen} aria-hidden data-slot="glider" className={cn(GROUND, className)} />}
    </>
  )
}
