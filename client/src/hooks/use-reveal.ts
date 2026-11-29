import * as React from "react"

/** Past this many rows the stagger stops counting, so a long list does not
    keep the last row waiting. */
const REVEAL_STAGGER = 14

/** What rises: a panel row, and anything that opts in. */
const REVEAL_ITEMS = "[data-panel-row], [data-reveal-item]"

/**
 * Rows rise into place, one after another, when a list is drawn: each row is
 * given its place (`--reveal-i`) and the container is marked `data-reveal` for
 * as long as the sweep takes (`index.css`), so a row that changes later (a
 * check, a filter) is never re-animated. Layout effect, so the first frame
 * already holds the rows at their start. `key` replays it.
 *
 * Born in the Panel; a select, a combobox and anything else listing rows on a
 * surface use it so their rows arrive the way a menu's do.
 */
export function useReveal(ref: React.RefObject<HTMLElement | null>, key?: unknown) {
  React.useLayoutEffect(() => {
    const el = ref.current
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const rows = el.querySelectorAll<HTMLElement>(REVEAL_ITEMS)
    rows.forEach((row, i) => row.style.setProperty("--reveal-i", String(Math.min(i, REVEAL_STAGGER))))
    el.setAttribute("data-reveal", "")
    const done = window.setTimeout(() => el.removeAttribute("data-reveal"), 260 + REVEAL_STAGGER * 18)
    return () => {
      window.clearTimeout(done)
      el.removeAttribute("data-reveal")
    }
  }, [ref, key])
}
