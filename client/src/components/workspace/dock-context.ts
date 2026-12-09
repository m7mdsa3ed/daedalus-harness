/* ── What the dock says to everything inside it ──
   The dock's public shape (`WorkspaceDock`, what `useDock` answers), the
   contexts it is handed down through.
   Split from `dock.tsx` so a panel, a tab or a menu can ask for the dock
   without importing the controller that implements it. */
import * as React from "react"
import type { IDockviewPanel } from "dockview-react"

import type { SavedLayout } from "@/lib/workspace/layout"
import { parsePanel, type PanelDescriptor, type PanelKind } from "@/lib/workspace/panels"

export interface OpenPanelOptions {
  /** Add a new tab at the end of the strip instead of replacing it. */
  newTab?: boolean
  /**
   * Where the caller thinks this panel *belongs* — navigation left or streams
   * below, one panel at a time.
   *
   * **It no longer splits the dock, and reads as `newTab`.** Every panel opens
   * the way a new thread does: a new tab at the end of its strip. Opening a
   * terminal used to cut the dock in half under the transcript, so the answer
   * to "open something" depended on
   * which something — and a layout the reader had arranged rearranged itself
   * under them. Splitting is still available and is now only ever *asked for*:
   * `splitActive` (the strip's chord and the palette's row), which names the
   * panel it moves.
   *
   * Kept as an option rather than deleted from a dozen call sites because it is
   * the one thing those callers know that the dock does not — if a preset or a
   * "restore this layout" ever wants to honour it again, it is still said. It
   * was always documented as a *preference*, not an instruction; this is the
   * dock exercising that.
   */
  direction?: "left" | "right" | "above" | "below"
  /** Open it without taking focus. */
  background?: boolean
  /** Exactly where it lands, said by the caller rather than remembered: a
      tab's own menu knows the strip, and the open behind it can be a server
      round trip away. */
  into?: PanelTarget
}

/** The four ways a split is made beside the strip it is asked of — the side a
    new column or row lands on. `within` is not one of them: that is a tab. */
export type SplitSide = "left" | "right" | "above" | "below"

/** A strip (dockview group id), and optionally the tab to land beside. */
export interface PanelTarget {
  group: string
  /** Right after this tab. Without `split`, in its tab group — made for the
      two of them if it has none, once the new panel exists, so a failed open
      leaves nothing behind. */
  beside?: string
  /** A new column or row beside the strip instead: the way to *see* both at
      once, which a tab group never does. Asked for by name, so it may split. */
  split?: "right" | "below"
}

/** `focus` is one group, maximised; the rest deal the open tabs round-robin
    across that many groups (never more groups than tabs). */
export type PresetId = "focus" | "columns" | "rows" | "columns3" | "grid"

/** Asked before a panel closes. `false` cancels the close. */
export type CloseGuard = () => boolean | Promise<boolean>

export interface WorkspaceDock {
  openPanel: (panel: PanelDescriptor, options?: OpenPanelOptions) => void
  openChat: (sessionId: string, options?: OpenPanelOptions) => void
  /** Navigate the tab in front to a route — what the address bar does. */
  openPage: (path: string, options?: { newTab?: boolean }) => void
  /** What the address bar does: a tab already showing the place comes forward,
      else the tab in front becomes it — both per the reader's `tabNavigation`
      — and a pinned tab, or none, gets a new one. `pop` is the browser's own
      Back/Forward, which steps the tab whose history holds the route; `ask`
      says the reader picked this thread, the one case `tabNavigation: "ask"`
      may put the question (`lib/workspace/open-where.ts`). */
  navigateActive: (path: string, options?: { pop?: boolean; ask?: boolean }) => void
  /** A new tab, always — ⌘N, the sidebar's row, the palette. On the New tab
      page unless told where. */
  openTab: (path?: string) => void
  /**
   * A route a surface outside the dock asked for by name — the sidebar's row
   * menus and a place dropped on the dock. The same landing rules `openTab`
   * keeps, plus the two things a drop can say that a click cannot: which strip
   * it landed on (`group`) and whether it makes a column or a row beside it
   * (`side`). A phone folds every split back, so `side` is ignored below `md`
   * — the route lands as a tab, which is the only shape a phone has.
   */
  openRoute: (path: string, options?: { side?: SplitSide; group?: string; index?: number }) => void
  /** One step back or forward in a tab's own history (the tab in front, or
      `id`), bringing it forward. False when there is nowhere to go. */
  goBack: (id?: string) => boolean
  goForward: (id?: string) => boolean
  /** Where a tab (the one in front, or `id`) has been and can return to. */
  tabHistory: (id?: string) => { back: readonly string[]; forward: readonly string[] }
  /** Bring an open panel to the front by id. */
  focusPanel: (id: string) => void
  closePanel: (id: string) => Promise<void>
  closeOthers: (id: string) => Promise<void>
  closeToTheRight: (id: string) => Promise<void>
  closeGroup: (id: string) => Promise<void>
  /** Move a panel (`id`, or the one in front of you) into a new column or row
      beside its own. */
  splitActive: (direction: "right" | "below" | "left" | "above", id?: string) => void
  toggleMaximize: (id?: string) => void
  /** The panel (`id`, or the one in front) takes the whole window — dock, sidebar
      and browser — and a second call puts it all back. */
  toggleFullscreen: (id?: string) => void
  /** Reorder the tab in front within its strip. False when it cannot move. */
  moveTab: (delta: -1 | 1) => boolean
  /** Send the tab in front to the pane that way, or split one off. False when
      there is nowhere to send it. */
  sendTab: (direction: "left" | "right" | "up" | "down") => boolean
  /** Equal shares for the row and column of the pane in front. */
  equalizePanes: () => void
  /** Every panel into one strip — the phone's rule and Reset layout. */
  stackAll: () => void
  resetLayout: () => void
  reopenClosed: () => void
  applyPreset: (preset: PresetId) => void
  /** Move a panel into a window of its own. Resolves false when the browser
      refused the window — a popup blocker, or a runtime with no `window.open`. */
  popoutPanel: (id?: string) => Promise<boolean>
  /** Move a panel into a floating group over the dock, or back into the grid
      if it is already floating. */
  toggleFloat: (id?: string) => void
  /** Keep a tab: it goes to the front of its group, loses its close button and
      is stepped over by every bulk close. */
  togglePin: (id: string) => void
  isPinned: (id: string) => boolean
  /** Keep the dock as it stands, contents and all, under a name. Unlike a
      preset, applying one opens and closes panels — see `lib/workspace/layout`. */
  saveLayoutAs: (name: string) => SavedLayout | null
  applySavedLayout: (id: string) => void
  deleteSavedLayout: (id: string) => void
  savedLayouts: () => SavedLayout[]
  /** A panel's veto on its own closing — live terminals. */
  registerCloseGuard: (id: string, guard: CloseGuard) => () => void
  /** Descriptors currently open, in tab order, for menus and the palette. */
  listPanels: () => { id: string; panel: PanelDescriptor; title: string }[]
  isPanelOpen: (id: string) => boolean
  hasClosedPanels: () => boolean
  /** The descriptor of the panel in front of you. The route only follows
      chats and pages, so this is
      the one thing that can answer "which project am I looking at" while a
      terminal or a preview has the focus. */
  activeDescriptor: () => PanelDescriptor | undefined

  /* ── The strip you are looking at ──
     All three act on the strip in front of you, because following it beats
     following a global order the reader cannot see. */
  /** Jump to the nth tab (0-based) of the group in front of you. */
  setTabIndex: (index: number) => void
  /** Walk that group's tabs, wrapping at both ends. */
  cycleTab: (delta: number) => void
  /** Close the tab in front of you, through the same guarded door its ✕ uses. */
  closeActiveTab: () => Promise<void>

  /* ── Tab groups ──
     Dockview's own: a coloured, labelled, collapsible run of tabs inside one
     strip. The chip is ours (`tab-group-chip.tsx`) and so is its menu
     (`tab-group-menu.tsx`); the dock owns what has to go through a guarded
     close, and what knows about projects. */
  /** Put a tab in a tab group of its strip — an existing one by id, or `null`
      for a new one. Answers the tab group's id. */
  addToTabGroup: (id: string, tabGroupId: string | null) => string | null
  removeFromTabGroup: (id: string) => void
  /** The tab groups of the strip a tab stands in, and which one holds it. */
  tabGroupsBeside: (id: string) => { groups: TabGroupRow[]; current?: string }
  /** Close every tab of a tab group through the guarded door, pins excepted. */
  closeTabGroup: (groupId: string, tabGroupId: string) => Promise<void>
  /** The name a tab group's tabs suggest (`lib/workspace/tab-groups.ts`); empty
      when they share nothing worth saying. */
  suggestTabGroupName: (groupId: string, tabGroupId: string) => string
  /** One named group per project in a strip, or in every strip without one. */
  groupByProject: (groupId?: string) => void

  /* ── The bottom panel ──
     A dockview edge group: a panel moved there leaves the grid for a strip
     along the bottom that collapses to its tabs, and goes away with its last
     panel. Never where anything *opens* — only where a tab is sent. */
  moveToBottom: (id: string) => void
  /** Back into the grid, beside the panel in front of you. */
  moveToMain: (id: string) => void
  isInBottom: (id: string) => boolean
  /** Collapse or expand the bottom panel. False when there is none. */
  toggleBottom: () => boolean
}

export interface TabGroupRow {
  id: string
  label: string
  /** Its tabs' titles, for a row that would otherwise be three "Group" lines. */
  hint: string
}

export const DockContext = React.createContext<WorkspaceDock | null>(null)

export function useDock(): WorkspaceDock {
  const dock = React.useContext(DockContext)
  if (!dock) throw new Error("useDock outside the workspace dock")
  return dock
}

/* ── What the strip's + opens ──
   Dockview renders the tab strip from components it is handed by name, so
   `TabActions` sits inside this tree with nothing but its own group's props.
   What the + opens is decided in `app-shell` (the New tab page, on the strip
   that asked), so it comes down as a context rather than being written a second
   time here.

   Deliberately the *callbacks* and not the dock: every surface that opens a
   panel — a tab's own menu, the chords, the palette — calls the one
   `openWorkspacePanel`, which is what keeps them from disagreeing about which
   side a panel docks on. */
export interface DockOpeners {
  /** A new tab, on the New tab page. `into` names the strip it was asked from
      (the strip's +), so it lands where the control standing there says. */
  onNewTab?: (into?: { group: string }) => void
  /** `reuse` shows the one you have (the chords); `target` says where a new
      one lands and whose project it acts on (a tab's own menu). */
  onOpenPanel?: (kind: PanelKind, reuse?: boolean, target?: OpenerTarget) => void
}

export interface OpenerTarget {
  into?: PanelTarget
  /** The project the panel acts on — the tab it was asked from, not whatever
      happens to be in front. */
  projectId?: string
}

export const DockOpenersContext = React.createContext<DockOpeners>({})

export function useDockOpeners(): DockOpeners {
  return React.useContext(DockOpenersContext)
}

/** Whether the chat panel this subtree lives in is the one in front: its tab is
    the active one of its group, and that group has the focus. `null` outside a
    chat panel (the landing console, an aside window), where there is no tab to
    ask. The URL cannot answer this alone — two tabs of one thread share a path. */
export const ChatPanelFrontContext = React.createContext<boolean | null>(null)

/** The URL says this thread is the routed one; two tabs of it say the same, so a
    key bound per composer also asks which tab is in front. */
export function useIsFrontPanel(): boolean {
  return React.useContext(ChatPanelFrontContext) !== false
}

/** The descriptor a live Dockview panel was opened with, or null. */
export function descriptorOf(panel: IDockviewPanel): PanelDescriptor | null {
  return parsePanel(panel.api.component, panel.params)
}

/** The tab-group palette, from the theme's own tokens rather than dockview's
    fixed hues, so a group's colour follows every theme. The id is what a
    layout stores; the value is resolved live, so a theme switch recolours
    every chip without touching a saved layout. */
export const TAB_GROUP_COLORS = [
  { id: "accent", value: "var(--primary)", label: "Accent" },
  ...[1, 2, 3, 4, 5].map((n) => ({ id: `chart-${n}`, value: `var(--chart-${n})`, label: `Chart ${n}` })),
]
