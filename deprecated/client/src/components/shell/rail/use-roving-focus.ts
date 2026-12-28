/* -- Arrow keys walk the rail --
   One tab stop for the whole rail (WAI-ARIA toolbar pattern): the arrows move
   focus between its items, Home and End jump to the ends, and Tab leaves.
   Items are found by selector inside the container rather than
   registered, so a footer menu's trigger -- a part this frame does not own --
   joins the walk by being wrapped, with no prop of its own.

   Roving tabindex is written straight onto the DOM: which item holds the stop
   is focus state, not render state, and a render per arrow press would re-draw
   every mark (and its tooltip) for nothing. Re-applied after each render so an
   item that mounts later (a project added) is reached too. */
import * as React from "react"

/* The rail's own items, and the buttons of the shared parts it stands in it
   (the brand, the footer's icons), joined by being wrapped in
   `[data-rail-part]`. */
const ITEM = "[data-rail-item], [data-rail-part] button"

export function useRovingFocus<T extends HTMLElement>(orientation: "vertical" | "horizontal") {
  const ref = React.useRef<T | null>(null)
  const current = React.useRef(0)

  const items = React.useCallback(() => {
    const root = ref.current
    if (!root) return []
    return Array.from(root.querySelectorAll<HTMLElement>(ITEM)).filter(
      (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true"
    )
  }, [])

  const apply = React.useCallback(() => {
    const list = items()
    if (list.length === 0) return
    current.current = Math.min(current.current, list.length - 1)
    list.forEach((el, index) => {
      el.tabIndex = index === current.current ? 0 : -1
    })
  }, [items])

  // eslint-disable-next-line react-hooks/exhaustive-deps -- every render: items come and go with the data
  React.useLayoutEffect(apply)

  const onFocus = (event: React.FocusEvent<T>) => {
    const list = items()
    const index = list.indexOf(event.target as HTMLElement)
    if (index === -1 || index === current.current) return
    current.current = index
    apply()
  }

  const onKeyDown = (event: React.KeyboardEvent<T>) => {
    const next = orientation === "vertical" ? "ArrowDown" : "ArrowRight"
    const prev = orientation === "vertical" ? "ArrowUp" : "ArrowLeft"
    if (![next, prev, "Home", "End"].includes(event.key)) return
    const list = items()
    const index = list.indexOf(document.activeElement as HTMLElement)
    if (index === -1) return
    event.preventDefault()
    const to =
      event.key === "Home" ? 0
      : event.key === "End" ? list.length - 1
      : (index + (event.key === next ? 1 : list.length - 1)) % list.length
    current.current = to
    apply()
    list[to]?.focus()
  }

  return { ref, onKeyDown, onFocus }
}
