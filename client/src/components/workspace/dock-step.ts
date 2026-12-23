/* ── A dock in step with its box ──
   Dockview answers a resize a frame late (its observer waits for an animation
   frame) and then places the panes, which it draws in an overlay beside the
   groups, a frame after that. A thread's pane holds a dock of its own, so what
   the reader saw move first was the edge under the pointer, then the strips, then
   the transcript, up to four frames apart: a sidebar being dragged pulled the
   page along in pieces.

   Here the same two things are done where the size is learned. A
   `ResizeObserver` runs after layout and before paint, and what it changes
   further down is observed again in the same frame, so the outer dock, the
   thread's dock and the transcript in it all have their new boxes in the frame
   the edge moved in. Dockview's own late answer still comes, and is told there is
   nothing left to do (`answered`). The formula for a pane's place is dockview's
   (`OverlayRenderContainer`).

   **One observer for every dock, and it lays the page out once.** Four threads
   side by side are four docks whose boxes change in the same frame. Each of them
   measuring what it had just written was a layout of the page apiece, twice over
   with dockview's own. So whatever changed together is written together, then
   measured together, then placed together.

   **What is written in the panes may be a frame behind, when there are several and
   the page is slow** (`pace`). Four transcripts laid out and painted at every width
   is most of what a frame costs, and edges that move at half the rate are what a
   reader calls lag. So every other frame moves the edges and the strips alone and
   leaves the panes' contents at the width they had: a few pixels, inside their own
   padding. Every pane does it in the same frame, so none is out of step with the
   next, and the last frame is always whole. */
import type { DockviewApi } from "dockview-react"

type Write = () => void
/** What else is measured off the groups: read now, and written when told to. */
export type Measure = () => Write

interface Stepped {
  api: DockviewApi
  also?: Measure
  shell: HTMLElement | null
  size: string
  /** When it was last answered, and whether that was a frame too slow to do whole. */
  at: number
  slow: boolean
  /** The panes whose contents are at the width of the frame before. */
  held: HTMLElement[]
}

interface Pane {
  pane: HTMLElement
  was: number
  width: number
  write: Write
}

/** Slower than this and the panes take turns with their edges. */
const SLOW_MS = 24
/** Longer than this since the last one, and it is not the same movement. */
const APART_MS = 200

const contentOf = (pane: HTMLElement) => pane.firstElementChild as HTMLElement | null

function release(dock: Stepped): void {
  for (const pane of dock.held) {
    contentOf(pane)?.style.removeProperty("width")
    pane.removeAttribute("data-held")
  }
  dock.held = []
}

/** Before the panes are given their new boxes: hold what is in them for this frame,
    or let go of what the last one held. */
function pace(dock: Stepped, panes: Pane[]): void {
  /* The frame's own time: a dock is answered twice in one, for its box and then for
     its groups', and the second is not another turn. */
  const now = Number(document.timeline.currentTime ?? 0)
  const since = now - dock.at
  if (since === 0) return
  dock.at = now
  if (since > APART_MS) dock.slow = false
  else if (since > SLOW_MS) dock.slow = true
  if (dock.held.length > 0) return release(dock)
  if (!dock.slow || panes.length < 2) return
  for (const { pane, width, was } of panes) {
    const content = contentOf(pane)
    if (!content || was === 0 || Math.abs(was - width) < 0.5) continue
    content.style.width = `${was}px`
    pane.setAttribute("data-held", "")
    dock.held.push(pane)
  }
  /* The movement may have ended on this frame: nothing else would let go. */
  const held = dock.held
  if (held.length > 0) requestAnimationFrame(() => requestAnimationFrame(() => dock.held === held && release(dock)))
}

/** Where every pane in front goes, over the group it belongs to. */
function panePlaces(api: DockviewApi, shell: HTMLElement, origin: DOMRect): Pane[] {
  return api.groups.flatMap((group) => {
    const pane = group.activePanel?.view.content.element.parentElement
    const box = group.element.querySelector<HTMLElement>(":scope > .dv-content-container")
    if (!pane?.classList.contains("dv-render-overlay") || !box || !group.activePanel?.api.isVisible) return []
    if (pane.parentElement !== shell) return []
    const at = box.getBoundingClientRect()
    if (at.width === 0 || at.height === 0) return []
    const write = () => {
      pane.style.left = `${at.left - origin.left}px`
      pane.style.top = `${at.top - origin.top}px`
      pane.style.width = `${at.width}px`
      pane.style.height = `${at.height}px`
      pane.style.visibility = ""
      pane.style.pointerEvents = ""
    }
    return [{ pane, was: pane.offsetWidth, width: at.width, write }]
  })
}

/* What dockview keeps to itself and this has to know. Not in its types: every use
   is guarded, and without them everything is laid out more often and nothing else
   changes. */
interface Inside {
  element?: HTMLElement
  _shellManager?: { _currentWidth: number; _currentHeight: number }
  _floatingOverlayHost?: HTMLElement
}
const inside = (api: DockviewApi): Inside => (api as unknown as { component?: Inside }).component ?? {}

/** Lay the grid out, without the measurement dockview ends one with: it is done
    here, with everybody else's (`floatPlace`). */
function layout(api: DockviewApi, width: number, height: number): void {
  const component = inside(api)
  const host = component._floatingOverlayHost
  if (host) component._floatingOverlayHost = undefined
  try {
    api.layout(width, height)
  } finally {
    if (host) component._floatingOverlayHost = host
  }
  /* It keeps the size it last answered and leaves an observation of the same one
     alone. Its answer to this frame comes in the next, with this frame's size:
     while something is moving that is a layout back to where the edge was, undone
     again a moment later. */
  const known = component._shellManager
  if (known && "_currentWidth" in known) Object.assign(known, { _currentWidth: width, _currentHeight: height })
}

/** The box floating groups live in stands over the grid. */
function floatPlace(api: DockviewApi, origin: DOMRect): Write[] {
  const { _floatingOverlayHost: host, element: grid } = inside(api)
  if (!host || !grid) return []
  const at = grid.getBoundingClientRect()
  return [
    () => {
      host.style.left = `${at.left - origin.left}px`
      host.style.top = `${at.top - origin.top}px`
      host.style.width = `${at.width}px`
      host.style.height = `${at.height}px`
    },
  ]
}

function answer(docks: Iterable<Stepped>): void {
  /* Hidden, it measures nothing, and nothing is what the panes would be given. */
  const shown = [...docks].flatMap((dock) => {
    const { shell } = dock
    return shell?.offsetParent ? [{ dock, shell, width: shell.clientWidth, height: shell.clientHeight }] : []
  })
  for (const { dock, width, height } of shown) {
    const size = `${width}x${height}`
    if (width === 0 || height === 0 || dock.size === size) continue
    dock.size = size
    layout(dock.api, width, height)
  }
  const writes = shown.flatMap(({ dock, shell }) => {
    const origin = shell.getBoundingClientRect()
    const panes = panePlaces(dock.api, shell, origin)
    return [
      () => pace(dock, panes),
      ...panes.map(({ write }) => write),
      ...floatPlace(dock.api, origin),
      ...(dock.also ? [dock.also()] : []),
    ]
  })
  for (const write of writes) write()
}

const owners = new Map<Element, Stepped>()
let shared: ResizeObserver | null = null
const observer = () =>
  (shared ??= new ResizeObserver((entries) => {
    answer(new Set(entries.flatMap(({ target }) => owners.get(target) ?? [])))
  }))

/** Keep `api`'s layout in the frame its box changed in. Returns the teardown. */
export function keepInStep(api: DockviewApi, also?: Measure): () => void {
  const dock: Stepped = { api, also, shell: null, size: "", at: -Infinity, slow: false, held: [] }
  const watched = new Set<Element>()
  /* The shell is dockview's and has no name in its API: it is what the first
     group stands in. A group's own box is watched too, for a divider. */
  const watch = () => {
    dock.shell ??= api.groups[0]?.element.closest<HTMLElement>(".dv-shell") ?? null
    const now = new Set<Element>(dock.shell ? [dock.shell] : [])
    for (const group of api.groups) {
      const box = group.element.querySelector(":scope > .dv-content-container")
      if (box && dock.shell?.contains(box)) now.add(box)
    }
    for (const el of watched) if (!now.has(el)) drop(el)
    for (const el of now) {
      if (watched.has(el)) continue
      watched.add(el)
      owners.set(el, dock)
      observer().observe(el)
    }
  }
  const drop = (el: Element) => {
    observer().unobserve(el)
    owners.delete(el)
    watched.delete(el)
  }
  watch()
  const disposables = [
    api.onDidAddGroup(watch),
    api.onDidRemoveGroup(watch),
    api.onDidMovePanel(watch),
    /* The pane that was in front is hidden at once and the next one was shown a
       frame later: an empty frame in every switch. */
    api.onDidActivePanelChange(() => answer([dock])),
  ]
  return () => {
    for (const el of [...watched]) drop(el)
    release(dock)
    disposables.forEach((disposable) => disposable.dispose())
  }
}
