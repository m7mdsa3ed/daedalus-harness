/* ── Thread docks ──
   Every chat tab on a wide screen is a dock of its own (`workspace/thread-dock.tsx`):
   the transcript and the panels about that thread — its readings, its shell,
   its preview, its files — moved and resized inside the tab. This
   module is the part with no component in it: the door the app's openers use
   to reach the dock of the thread in front, and where each thread's
   arrangement is kept.

   **A closed world.** A thread dock's panels never cross into the outer dock
   or out of it — a shell rooted in this thread's worktree means nothing beside
   another thread. Dockview already refuses a drop from another instance
   (nothing accepts `onUnhandledDragOver`), so the rule costs no code. */
import * as React from "react"
import type { SerializedDockview } from "dockview-react"

import { createLocalStore } from "@/lib/local-store"

export type ThreadPanelKind =
  | "transcript"
  | "changes"
  | "details"
  | "trace"
  | "terminal"
  | "web"
  | "browser"

export interface ThreadPanelOptions {
  /** For a browser: the tab to show. A reused panel is pointed at it. */
  browserTab?: string
}

export interface ThreadDockHandle {
  /** Show the one there is (`reuse`) or open one — a fresh shell for a
      terminal, the only kind a thread holds more than one of. */
  open: (kind: ThreadPanelKind, reuse?: boolean, options?: ThreadPanelOptions) => void
  jump: (id?: string, turn?: { turnId: string; seq: number }) => void
}

/* Which thread's dock a panel (or a tool row in its transcript) is in. Lives
   here, not in the component, so a tool view can ask without importing the
   dock that renders it. */
export interface ThreadDockValue {
  sessionId: string
  handle: ThreadDockHandle
}
export const ThreadDockContext = React.createContext<ThreadDockValue | null>(null)

/** The thread whose dock this panel is in, or null in the outer dock. */
export function useThreadDockSession(): string | null {
  return React.useContext(ThreadDockContext)?.sessionId ?? null
}

/** The dock's own handle, so a panel can bring a sibling pane forward — the
    Preview's "Send to agent" shows the transcript it just filled. Null in the
    outer dock. */
export function useThreadDockHandle(): ThreadDockHandle | null {
  return React.useContext(ThreadDockContext)?.handle ?? null
}

const docks = new Map<string, ThreadDockHandle>()

export function registerThreadDock(sessionId: string, handle: ThreadDockHandle): () => void {
  docks.set(sessionId, handle)
  return () => {
    if (docks.get(sessionId) === handle) docks.delete(sessionId)
  }
}

/** The dock of this thread, if its tab is mounted wide. Null on a phone, where
    the readings are the transcript's sheet and a panel opens in the outer dock. */
export function threadDock(sessionId: string | null | undefined): ThreadDockHandle | undefined {
  return sessionId ? docks.get(sessionId) : undefined
}

/* ── Layouts ──
   Per thread. A thread nobody has arranged is its transcript alone — every
   other panel is asked for from the + over the transcript. Device-local: how a
   thread is laid out is the reader's, not the conversation's. */
interface ThreadLayouts {
  by: Record<string, SerializedDockview>
  /** 2 once the layouts Details opened itself into are gone. */
  v: 2
}

/* Details opened beside every thread for a while, and each thread opened then
   was saved with it: that pair is the old default and not an arrangement. */
function withoutSeededDetails(by: ThreadLayouts["by"]): ThreadLayouts["by"] {
  return Object.fromEntries(
    Object.entries(by).filter(([, layout]) =>
      Object.keys(layout.panels ?? {}).some((id) => id !== "transcript" && id !== "details")
    )
  )
}

// ponytail: a save re-inserts its key, so the cap drops the thread arranged
// longest ago — never swept for deleted threads, which just age out.
const KEEP = 100

const layouts = createLocalStore<ThreadLayouts>(
  "daedalus.thread-dock.v1",
  (raw) => {
    const value = raw as Partial<ThreadLayouts> | null
    if (!value || typeof value.by !== "object" || !value.by) return { by: {}, v: 2 }
    return { by: value.v === 2 ? value.by : withoutSeededDetails(value.by), v: 2 }
  },
  { by: {}, v: 2 }
)

/* The Agents panel is a section of Details now. A layout that holds one has
   it renamed to Details; one that holds both loses the Agents tab. A group left
   with no tab at all makes `fromJSON` throw, which the dock answers by starting
   over — the same as any layout it cannot read. */
function withoutAgentsPanel(layout: SerializedDockview): SerializedDockview {
  const agents = Object.values(layout.panels).filter((panel) => panel.contentComponent === "agents")
  if (agents.length === 0) return layout
  const hasDetails = Object.values(layout.panels).some((panel) => panel.contentComponent === "details")
  const panels = { ...layout.panels }
  const renamed = new Map<string, string>()
  agents.forEach((panel, index) => {
    delete panels[panel.id]
    if (hasDetails || index > 0) return
    renamed.set(panel.id, "details")
    panels.details = { ...panel, id: "details", contentComponent: "details", title: "Details" }
  })
  const walk = <T,>(node: T): T => {
    const n = node as { type?: string; data?: unknown }
    if (n.type === "branch") return { ...n, data: (n.data as unknown[]).map(walk) } as T
    const data = n.data as { views: string[]; activeView?: string }
    const views = data.views.flatMap((id) => (renamed.has(id) ? [renamed.get(id)!] : panels[id] ? [id] : []))
    const active = data.activeView && renamed.has(data.activeView) ? renamed.get(data.activeView) : data.activeView
    return { ...n, data: { ...data, views, activeView: active && views.includes(active) ? active : views[0] } } as T
  }
  return { ...layout, panels, grid: { ...layout.grid, root: walk(layout.grid.root) } }
}

export function threadLayout(sessionId: string): SerializedDockview | undefined {
  const layout = layouts.get().by[sessionId]
  return layout && withoutAgentsPanel(layout)
}

export function saveThreadLayout(sessionId: string, layout: SerializedDockview): void {
  const { by } = layouts.get()
  const next = { ...by }
  delete next[sessionId]
  // ponytail: the transcript alone is the default, so it is not stored — a throwaway draft would otherwise age real layouts out.
  if (Object.keys(layout.panels).length > 1) next[sessionId] = layout
  const keys = Object.keys(next)
  for (const key of keys.slice(0, Math.max(0, keys.length - KEEP))) delete next[key]
  layouts.set({ by: next, v: 2 })
}
