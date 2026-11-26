/* ── A tab's own Back and Forward ──
   A tab is an outlet the sidebar, ⌘K and a link navigate, so it needs the one
   thing a browser tab has that made navigating it safe: the way back. Each tab
   keeps the routes it showed before the one it shows now (`back`) and the ones
   it stepped back from (`forward`), and the dock walks them (`goBack` /
   `goForward` in `dock.tsx`, ⌘[ / ⌘], the tab's menu, ⌘K).

   Keyed by **panel id**, and moved, not copied, when navigating replaces the
   panel — a thread becoming a page is a new dockview panel, but the same tab.
   In memory only, like a browser's own session history: a reload restores the
   tabs, not where each has been. That is also why this is not in the panel's
   params, which are storage (`panels.ts`). */
import * as React from "react"

export interface TabHistory {
  back: readonly string[]
  forward: readonly string[]
}

/** How far back a tab remembers. A browser keeps more; a tab here is navigated
    by clicks, not by reading, and fifty is past anything walked by hand. */
const DEPTH = 50

const EMPTY: TabHistory = Object.freeze({ back: Object.freeze([]), forward: Object.freeze([]) })
const histories = new Map<string, TabHistory>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

export function historyOf(panelId: string): TabHistory {
  return histories.get(panelId) ?? EMPTY
}

export function setHistory(panelId: string, next: TabHistory): void {
  const trimmed = { back: next.back.slice(-DEPTH), forward: next.forward.slice(-DEPTH) }
  if (trimmed.back.length === 0 && trimmed.forward.length === 0) histories.delete(panelId)
  else histories.set(panelId, trimmed)
  emit()
}

/** A navigation: where the tab was goes on its back stack, and Forward is spent. */
export function pushed(history: TabHistory, from: string | null): TabHistory {
  return { back: from ? [...history.back, from] : history.back, forward: [] }
}

/** The panel is gone — closed or pruned — so its history goes with it. */
export function forgetHistory(panelId: string): void {
  if (histories.delete(panelId)) emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Whether a tab can step either way, for the controls that offer it. A string
    snapshot, so a tab re-renders only when one of the two answers changes. */
export function useTabHistory(panelId: string): { canBack: boolean; canForward: boolean } {
  const read = () => {
    const history = historyOf(panelId)
    return `${history.back.length > 0 ? 1 : 0}${history.forward.length > 0 ? 1 : 0}`
  }
  const snapshot = React.useSyncExternalStore(subscribe, read, () => "00")
  return { canBack: snapshot[0] === "1", canForward: snapshot[1] === "1" }
}
