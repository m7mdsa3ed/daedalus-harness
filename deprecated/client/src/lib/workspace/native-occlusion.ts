/* ── Is anything drawn over the native browser? ──
   A desktop Browser panel is a WebContentsView laid over the panel's
   rectangle (electron/browser-host.cjs), and a native view paints above every
   DOM element. A menu, dialog, toast or drag ghost that overlaps it would be
   drawn underneath the page — so while one does, main swaps the view for a
   still of it (`desktop.browser.occlude`).

   The question is asked of the document, not of each component: one observer
   on `<body>` (where Base UI portals, toasts and dockview's drag ghosts land)
   and on the `<html>` attributes the app sets while a drag runs, and on each
   change a hit test of a grid of points over the panel with
   `document.elementsFromPoint` — if the first element at any point is not
   inside the panel's own box, something is in front of it. One rule covers
   every overlay the app has and every one it will grow, which a per-component
   list would not. Batched to one test per animation frame. */

/** Points sampled per axis: 5×5 catches a menu a quarter of the panel wide. */
const GRID = 5

/** Whether something outside `surface` is painted over any sampled point of it. */
export function isCovered(surface: Element, doc: Pick<Document, "elementsFromPoint"> = document): boolean {
  const rect = surface.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return false
  for (let i = 0; i < GRID; i++) {
    for (let j = 0; j < GRID; j++) {
      const x = rect.left + ((i + 0.5) * rect.width) / GRID
      const y = rect.top + ((j + 0.5) * rect.height) / GRID
      const top = doc.elementsFromPoint(x, y)[0]
      if (top && top !== surface && !surface.contains(top)) return true
    }
  }
  return false
}

/** Calls `onChange(covered)` whenever the answer changes. Returns the stop. */
export function watchOcclusion(surface: Element, onChange: (covered: boolean) => void): () => void {
  let covered = false
  let frame = 0
  const check = () => {
    frame = 0
    const next = isCovered(surface)
    if (next === covered) return
    covered = next
    onChange(covered)
  }
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(check)
  }
  const observer = new MutationObserver(schedule)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-open", "data-closed", "style", "class"] })
  observer.observe(document.documentElement, { attributes: true })
  window.addEventListener("resize", schedule)
  window.addEventListener("pointermove", schedule, { passive: true })
  return () => {
    observer.disconnect()
    window.removeEventListener("resize", schedule)
    window.removeEventListener("pointermove", schedule)
    if (frame) cancelAnimationFrame(frame)
  }
}
