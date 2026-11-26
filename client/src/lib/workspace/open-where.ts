/* ── "This tab or a new one?" ──
   A thread clicked from the sidebar, ⌘K, a link or a notification, that no tab
   shows yet, can take the place of the tab in front or open beside it — and
   which one is the reader's call, not the dock's (`tabNavigation: "ask"`, the
   default). The dock asks here and awaits the answer; the dropdown that answers
   (`components/workspace/open-where-menu.tsx`) is mounted once by app-shell
   and reads the question from this store. A module store for the reason
   `open-threads.ts` is one: the dock and the menu are not in one tree.

   **It drops from what was clicked.** A capture-phase listener notes the last
   element pressed (and where) before any handler navigates, so no call site
   passes an anchor: the row the reader clicked is where the choice appears. If
   that row is gone by the time the dock asks — ⌘K closes as its row runs — the
   menu hangs from the tab it would replace instead (`fallback`).

   One question at a time. A second click while the first is still up replaces
   it, and the first is answered `superseded` — the dock does nothing for it,
   because the route it was about has already moved on. */
import * as React from "react"

export type OpenWhere = "here" | "newTab"
export type OpenWhereAnswer = OpenWhere | "superseded" | null

export interface OpenWhereAsk {
  /** The thread being opened, as its row says it. */
  title: string
  /** The tab it would replace, as its tab says it. */
  current: string
  /** Why replacing that tab deserves a word: a turn still running or waiting
      on the reader, or a draft with words in it. */
  risk: "busy" | "draft" | null
  /** What to hang from when the clicked element is gone: the tab in front. */
  fallback?: HTMLElement
}

export interface OpenWhereAnchor {
  element?: HTMLElement
  point?: { x: number; y: number }
}

type Pending = OpenWhereAsk & { id: number; anchor: OpenWhereAnchor; resolve: (answer: OpenWhereAnswer) => void }

let pending: Pending | null = null
let counter = 0
/* The last answer, so it is the row the caret starts on. In memory: a
   remembered choice is the setting, and this is only a default. */
let last: OpenWhere = "here"
const listeners = new Set<() => void>()

/* ── What was clicked ──
   Recorded on every press, read only by an ask that follows within a moment:
   a press long ago is not what this question is about. */
const FRESH_MS = 1500
let pressed: { element: HTMLElement; point: { x: number; y: number }; at: number } | null = null
if (typeof document !== "undefined") {
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!(event.target instanceof HTMLElement)) return
      /* A press inside the menu itself is answering it, not asking again. */
      if (event.target.closest("[data-open-where-menu]")) return
      const element =
        event.target.closest<HTMLElement>("[data-thread-id],[data-panel-row],[data-slot=sidebar-menu-button],button,a,[role=option]") ??
        event.target
      pressed = { element, point: { x: event.clientX, y: event.clientY }, at: performance.now() }
    },
    true
  )
}

function anchorNow(fallback?: HTMLElement): OpenWhereAnchor {
  const recent = pressed && performance.now() - pressed.at < FRESH_MS ? pressed : null
  if (recent?.element.isConnected) return { element: recent.element, point: recent.point }
  if (fallback?.isConnected) return { element: fallback }
  return recent ? { point: recent.point } : {}
}

function emit(): void {
  for (const listener of [...listeners]) listener()
}

export function askOpenWhere(ask: OpenWhereAsk): Promise<OpenWhereAnswer> {
  pending?.resolve("superseded")
  return new Promise((resolve) => {
    counter += 1
    pending = { ...ask, id: counter, anchor: anchorNow(ask.fallback), resolve }
    emit()
  })
}

/** Answer the question on screen. `null` is a dismissal (Escape, a click away). */
export function answerOpenWhere(answer: OpenWhere | null): void {
  const current = pending
  if (!current) return
  pending = null
  if (answer) last = answer
  current.resolve(answer)
  emit()
}

export function lastOpenWhere(): OpenWhere {
  return last
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useOpenWhereAsk(): (OpenWhereAsk & { id: number; anchor: OpenWhereAnchor }) | null {
  return React.useSyncExternalStore(subscribe, () => pending, () => null)
}
