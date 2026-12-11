/* ── Workspace dock ──
   Dockview as a generic panel host. `chat` used to be the whole component map;
   it is now one registered kind among five (see `lib/workspace/panels.ts`),
   and everything the dock does — open, focus, split, close, restore, prune —
   speaks descriptors rather than session ids.

   Three rules hold this together:

   - **A panel id is its identity.** `panelId(descriptor)` is what makes
     reopening a resource focus the panel that already has it, and it is also
     what keeps one ACP connection per thread: two `thread:{id}` panels cannot
     exist, so a second view of a thread cannot mint a second connection.
   - **Params are storage.** Dockview serializes them verbatim, so a descriptor
     is a schema and `parsePanel` guards the way back in.
   - **Every close path is ours.** The default tab is replaced, so `closePanel`
     is the only door out — which is where a guarded panel gets to ask first.

   **One dockview instance.** Grouping tabs is dockview's own tab groups (a
   coloured chip over a run of tabs in one strip) and the bottom panel is its
   edge group. A second dockview inside a tab used to stand for both, and every
   question about "the panels" had to be asked of two instances — which is
   where the menu rows that did nothing on a grouped tab, and the drag between
   strips that dockview never accepted, came from.

   The controller is this file (`useWorkspaceDock`); the surface it drives is
   `dock-surface.tsx`, the shape and contexts every panel reads are
   `dock-context.ts`, and the header measurement is `dock-header.ts`. */
import { uuid } from "@/lib/uuid"
import { equalizeAround, watchSplits } from "@/components/workspace/dock-sizes"
import * as React from "react"
import { getPanelData, type DockviewApi, type DockviewGroupPanel, type IDockviewPanel, type SerializedDockview } from "dockview-react"

import {
  descriptorOf,
  TAB_GROUP_COLORS,
  type CloseGuard,
  type OpenPanelOptions,
  type PresetId,
  type SplitSide,
  type TabGroupRow,
  type WorkspaceDock,
} from "@/components/workspace/dock-context"
import { navigateTo, routedThreadId, threadPath } from "@/lib/router"
import { loadSettings } from "@/lib/settings"
import { cancelPrewarm } from "@/lib/prewarm"
import { useStoreHandle } from "@/lib/store"
import { useHotkey, useShortcut } from "@/hooks/use-hotkey"
import { MOBILE_BREAKPOINT } from "@/hooks/use-device"
import {
  deleteSavedLayout as forgetSavedLayout,
  listSavedLayouts,
  loadLayout,
  readSavedLayout,
  saveLayout,
  stashPanels,
  takeStashedPanels,
  saveNamedLayout,
} from "@/lib/workspace/layout"
import { loadActiveSpace } from "@/lib/spaces"
import { toggleFullscreen as toggleThreadFullscreen } from "@/lib/workspace/fullscreen"
import { forgetPanelPin, isPanelPinned, pinnedPanels, togglePanelPin } from "@/lib/workspace/panel-pins"
import {
  setActiveChat,
  setBesideHandler,
  setNewTabHandler,
  setOpenThreads,
  setRouteless,
} from "@/lib/workspace/open-threads"
import {
  forgetHistory,
  historyOf,
  pushed,
  setHistory,
  type TabHistory,
} from "@/lib/workspace/tab-history"
import { getPanelStatus } from "@/lib/workspace/panel-status"
import { loadDraft } from "@/lib/drafts"
import { toast } from "@/lib/toast"
import { askOpenWhere } from "@/lib/workspace/open-where"
import { PANEL_SPECS, panelId, pageKey, parsePanel, type PanelDescriptor } from "@/lib/workspace/panels"
import { useAllProjects } from "@/lib/queries/catalog"
import { layoutOptionsNow, useLayoutOptions } from "@/lib/layout-options"
import {
  autoProjectOf,
  groupStripByProject,
  hasAutoName,
  releaseTabGroup,
  slotOutsideTabGroups,
  suggestGroupName,
  UNTITLED,
  type ProjectName,
  type ProjectOf,
} from "@/lib/workspace/tab-groups"
import { useDockTools } from "@/components/workspace/dock-tools"

const SAVE_DEBOUNCE_MS = 300
/** How many closed panels ⌘⇧T can walk back through. */
const REOPEN_DEPTH = 10
/** How far one press of ⌥⇧+arrow moves a divider, as a share of the dock. A held
    key repeats, so a press is a nudge and a hold is a drag. */
const RESIZE_STEP = 0.03

/** `KeyboardEvent.key` → where the divider is pushed, and the side it comes
    from when there is nothing that way. */
const PUSH = {
  ArrowLeft: ["left", "right"],
  ArrowRight: ["right", "left"],
  ArrowUp: ["up", "down"],
  ArrowDown: ["down", "up"],
} as const

const isNarrow = () => window.innerWidth < MOBILE_BREAKPOINT

const isGrid = (group: DockviewGroupPanel | undefined) => group?.api.location.type === "grid"

/** A strip in the grid — the active one if it is, else the first. Never a
    float or the bottom panel: nothing is split off those, and a phone's fold
    lands in the grid. */
function gridGroupOf(api: DockviewApi): DockviewGroupPanel | undefined {
  return isGrid(api.activeGroup) ? api.activeGroup : api.groups.find(isGrid)
}

/** The route a focused panel stands for — chats and pages only: focusing a
    terminal must not navigate away from the thread it belongs to. */
function routeOf(panel: IDockviewPanel): string | null {
  const descriptor = descriptorOf(panel)
  if (descriptor?.kind === "chat") return threadPath(descriptor.sessionId)
  if (descriptor?.kind === "page") return descriptor.path
  return null
}

/** The panel a route stands for. A thread is a route and a page is a route,
    so every door that lands one — navigating, a new tab, a drop, a reopen —
    reads it from here and there is no third shape to forget. */
function descriptorFor(path: string): PanelDescriptor {
  const [pathname, query] = path.split("?")
  const sessionId = routedThreadId(pathname, query ? `?${query}` : "")
  return sessionId ? { kind: "chat", sessionId } : { kind: "page", path }
}

/** Whether a panel stands for the place a descriptor names: the same thread,
    or a page in the same place (`pageKey` — every settings section is one). */
function shows(panel: IDockviewPanel, target: PanelDescriptor): boolean {
  const here = descriptorOf(panel)
  if (target.kind === "chat") return here?.kind === "chat" && here.sessionId === target.sessionId
  if (target.kind === "page") return here?.kind === "page" && pageKey(here.path) === pageKey(target.path)
  return false
}

/** A pinned tab cannot be navigated, so what was asked of it opened beside it.
    The pin pulses once to say why (`index.css`, `data-pin-flash`). */
function flashPin(panel: IDockviewPanel): void {
  const element = panel.view.tab.element
  element.removeAttribute("data-pin-flash")
  // A reflow between the two, so a second flash inside the first restarts it.
  void element.offsetWidth
  element.setAttribute("data-pin-flash", "")
  window.setTimeout(() => element.removeAttribute("data-pin-flash"), 900)
}

/** A tab come to the front: bring it into view in its strip (dockview scrolls
    for nothing — the one picked in the palette can be off the end of a narrow
    strip) and point the URL at it. */
function followActive(panel: IDockviewPanel | undefined): void {
  if (!panel || !panel.api.isActive) return
  panel.view.tab.element.scrollIntoView({ inline: "nearest", block: "nearest" })
  const path = routeOf(panel)
  if (path && location.pathname + location.search !== path) navigateTo(path, { replace: true })
}

/** The chat panels open in the dock, in the order they were opened — what the
    sidebar's "Opened" tier lists and what Recents leaves out. */
function openChatThreads(panels: IDockviewPanel[]): string[] {
  /* A thread in two tabs is one open thread: the sidebar's tier and Recents
     ask *which* threads are open, not how many tabs show them. */
  const ids = new Set<string>()
  for (const panel of panels) {
    const descriptor = descriptorOf(panel)
    if (descriptor?.kind === "chat") ids.add(descriptor.sessionId)
  }
  return [...ids]
}

/** The first palette colour no tab group in `groups` wears yet. */
function freeColour(api: DockviewApi, groups: DockviewGroupPanel[]): string {
  const used = new Set(groups.flatMap((group) => api.getTabGroups({ groupId: group.id }).map((tg) => tg.color)))
  return (TAB_GROUP_COLORS.find((colour) => !used.has(colour.id)) ?? TAB_GROUP_COLORS[0]).id
}

export interface DockController extends WorkspaceDock {
  apiRef: React.RefObject<DockviewApi | null>
  onReady: (api: DockviewApi) => void
  /** Drop panels whose session or project no longer exists. A panel that is
      live but `foreign` (its project is in another space, answered as that
      space's id) is filed under that space instead — reopened by `switchSpace`
      when the space comes in front — and never on the reopen stack. */
  prunePanels: (
    live: { sessions: Iterable<string>; projects: Iterable<string> },
    foreign?: (panel: PanelDescriptor) => string | null
  ) => void
  /** Swap the dock to another space's tabs (`layout.ts` files each space's dock
      under its own key). `from`/`to` are space ids; `from` null is the first
      resolution, which adopts what is on screen rather than swapping it. */
  switchSpace: (from: string | null, to: string | null) => void
}

export function useWorkspaceDock(): DockController {
  const apiRef = React.useRef<DockviewApi | null>(null)
  const store = useStoreHandle()
  /* ── Which project a tab is ──
     A descriptor names it, a chat asks its session row; a project's name is the
     catalog's. Read through refs so the callbacks below stay stable while the
     lists move. */
  const projects = useAllProjects()
  const projectNamesRef = React.useRef(new Map<string, string>())
  projectNamesRef.current = new Map(projects.map((project) => [project.id, project.name]))
  const projectOf = React.useCallback<ProjectOf>(
    (descriptor) =>
      "projectId" in descriptor
        ? descriptor.projectId
        : descriptor.kind === "chat"
          ? store.getState().sessions.find((session) => session.id === descriptor.sessionId)?.projectId || undefined
          : undefined,
    [store]
  )
  const projectName = React.useCallback<ProjectName>((id) => projectNamesRef.current.get(id), [])
  /* The live dock's tidy pass (set in `onReady`): re-run when what it reads
     moves outside dockview — the project list arriving or a project renamed,
     and the auto-group switch turned on. */
  const tidyRef = React.useRef<(() => void) | null>(null)
  const projectNamesKey = projects.map((project) => `${project.id}:${project.name}`).join("|")
  const { autoGroupTabs } = useLayoutOptions()
  React.useEffect(() => tidyRef.current?.(), [projectNamesKey, autoGroupTabs])
  /* What ⌘⇧T walks back through: the panel, where it stood, and where it had
     been, so a reopened tab comes back in its own strip and keeps its Back. */
  const closedRef = React.useRef<
    { panel: PanelDescriptor; title: string; place?: { group: string; index: number }; history: TabHistory }[]
  >([])
  const guardsRef = React.useRef(new Map<string, CloseGuard>())
  /* Programmatic removals — a preset rebuild, a prune, replacing a tab — are
     not the user closing anything, so they must not land on the reopen stack
     or ⌘⇧T would resurrect a thread the server has already forgotten. */
  const silentRef = React.useRef(0)
  const serverIdRef = React.useRef<string | null>(null)
  if (serverIdRef.current === null) serverIdRef.current = loadSettings()?.id ?? "none"
  /* The debounced save, reachable from `switchSpace` — a space swap must cancel
     a pending write rather than let it land under the wrong space. */
  const saveTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /* The space whose tabs are on screen — moved only by `onReady` and
     `switchSpace`, never by the click. Every save files under this and not under
     the device's chosen space: that moves the instant a space is clicked, a
     render before the dock swaps, and a save landing in the gap wrote the old
     space's tabs under the new one (and pushed them to the server). */
  const heldSpaceRef = React.useRef("")

  const silently = React.useCallback(<T,>(fn: () => T): T => {
    silentRef.current += 1
    try {
      return fn()
    } finally {
      silentRef.current -= 1
    }
  }, [])

  /** A tab that can be navigated: a thread or a page. */
  const isNavigable = (panel: IDockviewPanel) =>
    panel.api.component === "chat" || panel.api.component === "page"

  /* ── A draft's warm process goes with the last tab showing it ──
     A prewarmed process belongs to the draft, not to a tab (`lib/prewarm.ts`),
     so the moment nobody can send it the server should stop holding it. Three
     things remove a chat tab — the reader's Close, a route repointing the tab in
     front, and a panel opened in a place another one occupied — and the last two
     go through `silently`, so this is a function they all call rather than a
     block inside one of them.

     Two tabs of one thread are legal (`openTab` shows a thread again), so the
     check is whether *another* panel still holds this session. And it is a
     draft or nothing: a thread with a row owns the process it spawned, which no
     tab closing may take away. Fire and forget, because the TTL and the cap are
     the guarantee and this is only promptness. */
  const releaseDraft = React.useCallback((panel: IDockviewPanel, api: DockviewApi) => {
    const descriptor = descriptorOf(panel)
    if (descriptor?.kind !== "chat") return
    const { sessionId } = descriptor
    if (!store.getState().sessions.find((s) => s.id === sessionId)?.draft) return
    const stillShown = api.panels.some((other) => {
      if (other === panel) return false
      const there = descriptorOf(other)
      return there?.kind === "chat" && there.sessionId === sessionId
    })
    if (stillShown) return
    const settings = loadSettings()
    if (settings) cancelPrewarm(settings, sessionId)
  }, [store])

  const findPanel = React.useCallback((id: string) => apiRef.current?.getPanel(id), [])

  /** The panel a tab's menu names, or the one in front of you. */
  const panelFor = React.useCallback(
    (id?: string): IDockviewPanel | undefined =>
      id ? findPanel(id) : (apiRef.current?.activeGroup?.activePanel ?? undefined),
    [findPanel]
  )

  const activeDescriptor = React.useCallback((): PanelDescriptor | undefined => {
    const panel = apiRef.current?.activeGroup?.activePanel
    return (panel && descriptorOf(panel)) ?? undefined
  }, [])

  /* ── A tab is an isolated outlet, with a way back ──
     Like a browser's: it shows whatever you navigate it to, it can show what
     another tab already shows (so ids are unique, `tabId` on a chat and a
     counter on a page), and it remembers where it has been
     (`lib/workspace/tab-history.ts`).

     Two doors. **`navigateActive(path)`** is what the address bar does (a
     sidebar row, ⌘K, a link, a notification). It does nothing when the tab in
     front is already there — which keeps switching tabs idempotent, since the
     dock writes the focused tab's path to the URL and the URL writes it back —
     and otherwise follows the reader's `tabNavigation`: a tab already showing
     the place comes forward ("switch", the default), else the tab in front
     *becomes* it, in the same spot, with where it was on its Back stack.
     "replace" skips the look-up; "newTab" opens at the end of the strip
     instead of replacing. A pinned tab is never navigated: the place opens
     in a new tab at the end, and the pin says why. **`openTab(path)`** is a
     new tab, always, at the end of the strip — the strip's +, "New tab" —
     on the New tab page (`/`) unless it is told where. */
  const addTab = React.useCallback(
    (
      descriptor: PanelDescriptor,
      place?: { replace?: IDockviewPanel; group?: string; side?: SplitSide; index?: number; history?: TabHistory }
    ) => {
      const api = apiRef.current
      if (!api) return undefined
      let desc = descriptor
      let id = panelId(desc)
      if (desc.kind === "chat") {
        while (api.getPanel(id)) {
          desc = { ...desc, tabId: uuid().slice(0, 6) }
          id = panelId(desc)
        }
      } else if (desc.kind === "page") {
        const key = pageKey(desc.path)
        id = `page:${key}`
        for (let n = 2; api.getPanel(id); n += 1) id = `page:${key}:${n}`
      }
      const anchor = place?.replace ?? api.activeGroup?.activePanel
      /* A strip named by the caller (a drop on *that* strip) wins over the one
         the tab in front stands in. */
      const named = place?.group ? api.groups.find((candidate) => candidate.id === place.group) : undefined
      const group = named ?? anchor?.group ?? api.activeGroup ?? undefined
      /* A split is made beside the strip it was asked of — the named one, else
         the one in front — and never on a phone, where the fold takes it away
         in the next microtask. */
      const side = place?.side
      const strip = named ?? api.activeGroup
      const split = side && strip && isGrid(strip) && !isNarrow() ? strip : undefined
      /* A new tab opens at the end of its strip, like a browser's. An index
         said by the caller (a drop between two tabs, a reopen where the tab
         stood) still wins, and a tab standing in another's place keeps that
         place — neither is a new tab in the strip's own sense. `anchor` is
         still read for the strip it stands in when no strip was named. */
      const replaced = place?.replace
      const asked =
        group && place?.index !== undefined
          ? Math.max(0, Math.min(place.index, group.panels.length))
          : replaced && anchor && group?.panels.includes(anchor)
            ? group.panels.indexOf(anchor) + 1
            : undefined
      /* A tab standing in another's place takes its tab group with the place;
         any other new tab lands outside every group's run — at the nearer
         edge when a slot was named, and at the end (past every run) when it
         was not. */
      const inherit =
        replaced && group && replaced.group === group
          ? api.getTabGroupForPanel({ groupId: group.id, panelId: replaced.id })
          : undefined
      const index =
        group && asked !== undefined && !inherit
          ? slotOutsideTabGroups(api, group, asked, place?.index !== undefined ? "nearest" : "after")
          : asked
      const added = api.addPanel({
        id,
        component: desc.kind,
        title: PANEL_SPECS[desc.kind].defaultTitle,
        params: desc as unknown as Record<string, unknown>,
        position: split && side
          ? { referenceGroup: split.id, direction: side }
          : group
            ? { referenceGroup: group.id, direction: "within" as const, index }
            : undefined,
      })
      if (added && place?.history) setHistory(added.id, place.history)
      if (added && inherit && group && replaced)
        api.addPanelToTabGroup({
          groupId: group.id,
          tabGroupId: inherit.id,
          panelId: added.id,
          index: inherit.indexOfPanel(replaced.id) + 1,
        })
      if (replaced) {
        releaseDraft(replaced, api)
        silently(() => api.removePanel(replaced))
      }
      return added
    },
    [releaseDraft, silently]
  )

  /** Put `path` in `panel`'s place — the same tab, pointed somewhere else —
      with `history` as its Back and Forward. A page pointed at a page is
      repointed (the same dockview panel); anything else is a new panel where
      the old one stood. Answers the panel standing there now. */
  const landIn = React.useCallback(
    (panel: IDockviewPanel, path: string, history: TabHistory): IDockviewPanel | undefined => {
      const target = descriptorFor(path)
      const here = descriptorOf(panel)
      if (target.kind === "page" && here?.kind === "page") {
        if (here.path !== path) panel.api.updateParameters({ kind: "page", path })
        setHistory(panel.id, history)
        return panel
      }
      if (target.kind === "chat" && here?.kind === "chat" && here.sessionId === target.sessionId) {
        setHistory(panel.id, history)
        return panel
      }
      return addTab(target, { replace: panel, history })
    },
    [addTab]
  )

  /** One step of a tab's Back (-1) or Forward (+1): the tab in front, or the
      one named. The tab comes forward with it, as a browser tab does when you
      press its Back. False when there is nowhere to go. */
  const travel = React.useCallback(
    (direction: -1 | 1, id?: string): boolean => {
      const panel = panelFor(id)
      if (!panel || !isNavigable(panel)) return false
      const history = historyOf(panel.id)
      const path = (direction < 0 ? history.back : history.forward).at(-1)
      if (!path) return false
      const here = routeOf(panel)
      const next: TabHistory =
        direction < 0
          ? { back: history.back.slice(0, -1), forward: here ? [...history.forward, here] : history.forward }
          : { back: here ? [...history.back, here] : history.back, forward: history.forward.slice(0, -1) }
      const landed = landIn(panel, path, next)
      if (!landed) return false
      landed.api.setActive()
      /* A repointed page changes no active panel, so nothing else writes the
         URL for it; the route effect then finds this tab already there. */
      if (location.pathname + location.search !== path) navigateTo(path, { replace: true })
      return true
    },
    [panelFor, landIn]
  )

  /** The browser's Back and Forward — and a phone's back gesture — land on the
      tab that has been there, not on whichever tab is in front: the tab in
      front first, then any other whose next step either way is this route. */
  const travelTo = React.useCallback(
    (path: string): boolean => {
      const api = apiRef.current
      if (!api) return false
      const active = api.activeGroup?.activePanel
      const order = active ? [active, ...api.panels.filter((panel) => panel !== active)] : api.panels
      for (const panel of order) {
        if (!isNavigable(panel)) continue
        const { back, forward } = historyOf(panel.id)
        if (back.at(-1) === path) return travel(-1, panel.id)
        if (forward.at(-1) === path) return travel(1, panel.id)
      }
      return false
    },
    [travel]
  )

  /** A tab already standing for `target`: the one in front, then its strip,
      then the grid, then anywhere. A pinned page is kept where it is pointed,
      so it only counts when it is pointed exactly there. */
  const showing = React.useCallback((target: PanelDescriptor): IDockviewPanel | undefined => {
    const api = apiRef.current
    if (!api) return undefined
    const all = api.panels.filter((panel) => {
      if (!shows(panel, target)) return false
      const here = descriptorOf(panel)
      return !(target.kind === "page" && here?.kind === "page" && here.path !== target.path && isPanelPinned(panel.id))
    })
    return (
      all.find((panel) => panel.api.isActive) ??
      all.find((panel) => panel.group === api.activeGroup) ??
      all.find((panel) => isGrid(panel.group)) ??
      all[0]
    )
  }, [])

  /** Why a tab about to be replaced is worth a word: a turn running or waiting
      on the reader, or a draft with words in it. Read *before* the replace —
      the status goes with the panel. */
  const riskOf = React.useCallback(
    (panel: IDockviewPanel): "busy" | "draft" | null => {
      const descriptor = descriptorOf(panel)
      if (descriptor?.kind !== "chat") return null
      const tone = getPanelStatus(panel.id)?.tone
      if (tone === "running" || tone === "attention") return "busy"
      const meta = store.getState().sessions.find((session) => session.id === descriptor.sessionId)
      return meta?.draft && loadDraft(descriptor.sessionId).trim() ? "draft" : null
    },
    [store]
  )

  /* Nothing is lost by a replace — the tab's Back has it — but a running turn
     or a half-written draft vanishing on a misclick should not depend on the
     reader knowing that, so the way back is on the toast too. */
  const offerUndo = React.useCallback(
    (risk: "busy" | "draft", title: string, from: string, landed: IDockviewPanel) => {
      const id = landed.id
      toast(`Replaced “${title}”`, {
        id: "dock-tab-replaced",
        description:
          risk === "busy"
            ? "It is still running. Back in this tab returns to it."
            : "Your draft is kept. Back in this tab returns to it.",
        action: {
          label: "Undo",
          onClick: () => {
            if (historyOf(id).back.at(-1) === from) travel(-1, id)
          },
        },
      })
    },
    [travel]
  )

  /** Make the tab in front `path` — the replace half of navigating — with
      where it was on its Back, and an Undo when what it drops was busy. */
  const replaceActive = React.useCallback(
    (active: IDockviewPanel, path: string) => {
      const from = routeOf(active)
      const risk = riskOf(active)
      const title = active.title ?? PANEL_SPECS.chat.defaultTitle
      /* The New tab page is spent by what it opens: Back to it would mint a
         fresh draft, not return to anything. */
      const back = from && pageKey(from) !== "home" ? from : null
      const landed = landIn(active, path, pushed(historyOf(active.id), back))
      if (risk && back && landed && landed !== active) offerUndo(risk, title, back, landed)
      return landed
    },
    [landIn, riskOf, offerUndo]
  )

  /* A thread you asked for was already open, so its tab came forward instead
     of a second copy — said, so the jump is not a mystery, with the one thing
     the reader might have meant instead. */
  const hintSwitched = React.useCallback(
    (landed: IDockviewPanel, from: IDockviewPanel | undefined, path: string) => {
      const title = landed.title ?? PANEL_SPECS.chat.defaultTitle
      const back = from && isNavigable(from) && !isPanelPinned(from.id) ? from.id : null
      toast(`Switched to “${title}”`, {
        id: "dock-tab-switched",
        description: "It was already open in a tab.",
        duration: 4000,
        action: back
          ? {
              label: "Open here too",
              onClick: () => {
                const panel = apiRef.current?.getPanel(back)
                if (!panel) return
                panel.api.setActive()
                replaceActive(panel, path)?.api.setActive()
              },
            }
          : undefined,
      })
    },
    [replaceActive]
  )

  const navigateActive = React.useCallback(
    (path: string, options?: { pop?: boolean; ask?: boolean }) => {
      const api = apiRef.current
      if (!api) return
      const target = descriptorFor(path)
      const active = api.activeGroup?.activePanel
      const here = active ? descriptorOf(active) : null
      const there = target.kind === "chat" ? !!active && shows(active, target) : here?.kind === "page" && here.path === path
      if (there) return
      if (options?.pop && travelTo(path)) return
      const mode = layoutOptionsNow().tabNavigation
      /* A New tab page is somewhere you came *to go somewhere*: it becomes the
         place (whatever `tabNavigation` says), or is spent when the place is a
         tab you already have — never left behind as a tab of nothing. */
      const fresh = here?.kind === "page" && pageKey(here.path) === "home" && !!active && !isPanelPinned(active.id)
      if (mode !== "replace") {
        const open = showing(target)
        if (open && open !== active) {
          const was = descriptorOf(open)
          const landed = was?.kind === "page" && was.path !== path ? landIn(open, path, pushed(historyOf(open.id), was.path)) : open
          landed?.api.setActive()
          /* Switching away from a New tab page spends it, as Chrome's omnibox
             "Switch to tab" does — left behind it is a tab of nothing. */
          if (fresh && active) {
            releaseDraft(active, api)
            silently(() => api.removePanel(active))
          } else if (landed && target.kind === "chat" && options?.ask && layoutOptionsNow().tabSwitchHint) {
            hintSwitched(landed, active, path)
          }
          return
        }
      }
      /* A page is a place you visit, not a thing you keep: the dock holds one
         browsing tab for pages. The page tab in front becomes the place; else
         an unpinned page tab elsewhere is repointed; only then a new tab — so
         reading settings, then schedules, then a project costs one tab, and
         never the chat you were reading. */
      if (target.kind === "page") {
        const browsing = (panel: IDockviewPanel) =>
          isNavigable(panel) && !isPanelPinned(panel.id) && descriptorOf(panel)?.kind === "page"
        if (active && browsing(active)) {
          replaceActive(active, path)
          return
        }
        const reuse =
          api.panels.find((panel) => browsing(panel) && panel.group === api.activeGroup) ??
          api.panels.find((panel) => browsing(panel) && isGrid(panel.group))
        if (reuse) {
          replaceActive(reuse, path)?.api.setActive()
          return
        }
        addTab(target)
        return
      }
      if (active && isNavigable(active)) {
        if (isPanelPinned(active.id)) {
          if (mode !== "newTab") flashPin(active)
        } else if (mode === "ask" && options?.ask && target.kind === "chat" && !fresh) {
          /* A thread no tab shows, clicked by the reader: their call. The
             question is about the tab in front *now*, so the answer lands on
             that tab only if it is still the one in front — a reader who moved
             on while it was up gets a new tab rather than a replaced one. */
          const meta = store.getState().sessions.find((session) => session.id === target.sessionId)
          const asked = active
          void askOpenWhere({
            title: meta?.title || "Untitled thread",
            current: asked.title ?? "this tab",
            risk: riskOf(asked),
            fallback: asked.view.tab.element,
          }).then((answer) => {
            const now = apiRef.current
            if (!now || answer === "superseded") return
            if (!answer) {
              /* Dismissed: the URL already names the thread, and it has to
                 name what is on screen again. */
              const front = now.activeGroup?.activePanel
              const route = front ? routeOf(front) : null
              if (route && location.pathname + location.search !== route) navigateTo(route, { replace: true })
              return
            }
            const still = now.getPanel(asked.id)
            if (answer === "here" && still && still.api.isActive) replaceActive(still, path)
            else addTab(target)?.api.setActive()
          })
          return
        } else if (mode !== "newTab" || fresh) {
          replaceActive(active, path)
          return
        }
      }
      addTab(target)
    },
    [addTab, landIn, travelTo, showing, riskOf, replaceActive, hintSwitched, releaseDraft, silently, store]
  )

  /* ── A route, by name ──
     The door every surface outside the dock knocks on: a sidebar row's "Open in
     new tab" (`lib/workspace/open-threads`), a place dropped on the dock
     (`dock-drop.tsx`, which also says between which two tabs), and `openTab`
     itself, which is the same thing with nothing said about where it lands. */
  const openRoute = React.useCallback(
    (path: string, options?: { side?: SplitSide; group?: string; index?: number }) => {
      addTab(descriptorFor(path), options)
    },
    [addTab]
  )

  const openTab = React.useCallback((path = "/") => openRoute(path), [openRoute])

  const openPage = React.useCallback(
    (path: string, options?: { newTab?: boolean }) => (options?.newTab ? openTab(path) : navigateActive(path)),
    [navigateActive, openTab]
  )

  const goBack = React.useCallback((id?: string) => travel(-1, id), [travel])
  const goForward = React.useCallback((id?: string) => travel(1, id), [travel])

  const focusPanel = React.useCallback((id: string) => {
    findPanel(id)?.api.setActive()
  }, [findPanel])

  const tabHistory = React.useCallback((id?: string): TabHistory => {
    const panel = panelFor(id)
    return panel ? historyOf(panel.id) : { back: [], forward: [] }
  }, [panelFor])

  const openPanel = React.useCallback(
    (panel: PanelDescriptor, options?: OpenPanelOptions) => {
      const aim = options?.into
      const api = apiRef.current
      if (!api || !PANEL_SPECS[panel.kind].implemented) return
      /* One door for a page, whoever knocks. A caller that asked for a new tab
         gets one: ⌘⇧T bringing a page back used to land it on top of the chat
         in front, because this dropped `newTab` on the way through. */
      if (panel.kind === "page") return openPage(panel.path, { newTab: !!options?.newTab })

      /* Tabs are isolated: opening a thread that is already open is a second tab
         of it, not a refocus of the first. */
      if (panel.kind === "chat" && api.getPanel(panelId(panel)))
        panel = { ...panel, tabId: uuid().slice(0, 6) }
      const id = panelId(panel)
      const existing = api.getPanel(id)
      if (existing) {
        /* Same id, different params is "the same surface, pointed somewhere
           else" — the Preview panel following a second file is the case, since
           its `viewId` is its identity and the file is not. Both sides normalized through `parsePanel`, so the order some
           caller wrote its literal in does not count as a change. */
        if (JSON.stringify(descriptorOf(existing)) !== JSON.stringify(parsePanel(panel.kind, panel)))
          existing.api.updateParameters(panel as unknown as Record<string, unknown>)
        if (!options?.background) existing.api.setActive()
        return
      }

      /* Side by side, asked for by name: a new column or row beside the
         named strip — the only open that splits. */
      const aimedStrip = aim ? api.groups.find((group) => group.id === aim.group) : undefined
      if (aim?.split && aimedStrip && isGrid(aimedStrip) && !isNarrow()) {
        api.addPanel({
          id,
          component: panel.kind,
          title: PANEL_SPECS[panel.kind].defaultTitle,
          params: panel as unknown as Record<string, unknown>,
          inactive: options?.background,
          position: { referenceGroup: aimedStrip.id, direction: aim.split },
        })
        return
      }

      /* Where a new panel lands: the strip the caller named; else beside the
         panel of the same kind you were last looking at, because that is the
         strip that kind belongs to — a chat opens among the chats even when a
         terminal has focus. */
      const aimed = aimedStrip
      const siblings = api.panels.filter((candidate) => candidate.api.component === panel.kind)
      const current = aimed
        ? (aimed.activePanel ?? undefined)
        : (siblings.find((candidate) => candidate.api.isActive) ??
          siblings.find((candidate) => candidate.group.activePanel === candidate) ??
          siblings[0] ??
          api.activeGroup?.activePanel)
      /* ── Opening never splits ──
         Every panel arrives the way a new thread does: a new tab at the end
         of its strip. The side a caller asked for is read as "and do not
         replace what is in front of me" and nothing more. Splitting is asked
         for by name (`splitActive`). */
      const newTab = options?.newTab || !!options?.direction

      /* A thread navigates the tab in front like a page does: when it was not
         asked to open beside it, it takes the place of the active thread or
         page (never a pinned one, never a terminal or a board). */
      const active = api.activeGroup?.activePanel
      const navigates =
        panel.kind === "chat" && !newTab && !aimed && !!active && isNavigable(active) && !isPanelPinned(active.id)

      const group = aimed ?? (navigates ? active?.group : current?.group)

      /* Replace-in-place: the panel you came from goes away unless you asked
         for a new tab. Only same-kind panels — and never chats, which every
         caller opens with `newTab`. */
      const replace = navigates || (!!current && current.api.component === panel.kind && !newTab && panel.kind !== "chat")
      const anchor = aim?.beside ? api.getPanel(aim.beside) : undefined
      const beside = anchor && anchor.group === group ? anchor : undefined
      const replaced = navigates ? active : current
      /* Taking a grouped tab's place takes its tab group; a tab opened beside
         one joins it below. Anything else lands outside every group's run. */
      const inherit =
        replace && !beside && replaced && group && replaced.group === group
          ? api.getTabGroupForPanel({ groupId: group.id, panelId: replaced.id })
          : undefined
      /* A new tab goes at the end of the strip (`undefined` would append,
         but said out loud so the tab-group rule below never reads it as a
         slot inside a run). A replacement keeps the replaced tab's place,
         still outside every group's run unless it inherits the group. */
      const index = group
        ? beside
          ? group.panels.indexOf(beside) + 1
          : replace
            ? inherit
              ? group.panels.indexOf(replaced as IDockviewPanel) + 1
              : slotOutsideTabGroups(api, group, group.panels.indexOf(replaced as IDockviewPanel) + 1)
            : slotOutsideTabGroups(api, group, group.panels.length)
        : undefined

      api.addPanel({
        id,
        component: panel.kind,
        title: PANEL_SPECS[panel.kind].defaultTitle,
        params: panel as unknown as Record<string, unknown>,
        inactive: options?.background,
        position: group ? { referenceGroup: group.id, direction: "within" as const, index } : undefined,
      })
      if (inherit && group && replaced)
        api.addPanelToTabGroup({
          groupId: group.id,
          tabGroupId: inherit.id,
          panelId: id,
          index: inherit.indexOfPanel(replaced.id) + 1,
        })

      if (replace && replaced && !beside) {
        releaseDraft(replaced, api)
        silently(() => api.removePanel(replaced))
      }
      /* With the tab it was opened from: its tab group, made for the two of
         them if it has none — only now that the panel exists, so an open that
         failed upstream never left a group of one behind. */
      if (beside && group) {
        let tabGroup = api.getTabGroupForPanel({ groupId: group.id, panelId: beside.id })
        if (!tabGroup) {
          tabGroup = api.createTabGroup({ groupId: group.id, color: freeColour(api, [group]), componentParams: { autoName: true } })
          api.addPanelToTabGroup({ groupId: group.id, tabGroupId: tabGroup.id, panelId: beside.id })
        }
        /* The index counts within the tab group, not the strip. */
        api.addPanelToTabGroup({
          groupId: group.id,
          tabGroupId: tabGroup.id,
          panelId: id,
          index: tabGroup.indexOfPanel(beside.id) + 1,
        })
      }
    },
    [releaseDraft, silently, openPage]
  )

  const openChat = React.useCallback(
    (sessionId: string, options?: OpenPanelOptions) => openPanel({ kind: "chat", sessionId }, options),
    [openPanel]
  )

  /* Every panel can be closed, the last one included: an empty dock goes to
     the landing console (`onDidRemovePanel` in `dock-surface.tsx`). */
  const removeWithGuard = React.useCallback(async (panel: IDockviewPanel): Promise<boolean> => {
    const api = apiRef.current
    if (!api) return false
    const guard = guardsRef.current.get(panel.id)
    if (guard && !(await guard())) return false
    /* A pin belongs to a panel, not to an id: leaving it behind would pin
       whatever next earns that name. */
    forgetPanelPin(panel.id)
    const descriptor = descriptorOf(panel)
    if (descriptor && silentRef.current === 0) {
      closedRef.current = [
        {
          panel: descriptor,
          title: panel.title ?? PANEL_SPECS[descriptor.kind].defaultTitle,
          place: { group: panel.group.id, index: panel.group.panels.indexOf(panel) },
          history: historyOf(panel.id),
        },
        ...closedRef.current.filter((entry) => panelId(entry.panel) !== panel.id),
      ].slice(0, REOPEN_DEPTH)
    }
    releaseDraft(panel, api)
    api.removePanel(panel)
    return true
  }, [releaseDraft])

  const closePanel = React.useCallback(
    async (id: string) => {
      const panel = findPanel(id)
      if (panel) await removeWithGuard(panel)
    },
    [findPanel, removeWithGuard]
  )

  /** Panels sharing a strip with `id`, in tab order. Recomputed per call — a
      snapshot taken at render could close the wrong tabs after a drag. */
  const groupPanels = React.useCallback(
    (id: string): IDockviewPanel[] => [...(findPanel(id)?.group.panels ?? [])],
    [findPanel]
  )

  /* Bulk closes stop at the first refusal rather than skipping past it, and
     step over a pinned tab — you pinned it so the tidy-up would go around it.
     Closing it stays possible: its own Close, which names it. */
  const closeEach = React.useCallback(
    async (panels: IDockviewPanel[]) => {
      for (const panel of panels) {
        if (isPanelPinned(panel.id)) continue
        if (!(await removeWithGuard(panel))) return
      }
    },
    [removeWithGuard]
  )

  const closeOthers = React.useCallback(
    (id: string) => closeEach(groupPanels(id).filter((panel) => panel.id !== id)),
    [closeEach, groupPanels]
  )

  const closeToTheRight = React.useCallback(
    (id: string) => {
      const panels = groupPanels(id)
      const index = panels.findIndex((panel) => panel.id === id)
      return index < 0 ? Promise.resolve() : closeEach(panels.slice(index + 1))
    },
    [closeEach, groupPanels]
  )

  const closeGroup = React.useCallback((id: string) => closeEach(groupPanels(id)), [closeEach, groupPanels])

  const splitActive = React.useCallback(
    (direction: "right" | "below" | "left" | "above", id?: string) => {
      const api = apiRef.current
      /* One strip below `md`, by construction (the fold in `dock-surface.tsx`),
         so a split asked for on a phone is one the fold takes away. */
      if (!api || isNarrow()) return
      const panel = panelFor(id)
      /* Splitting moves the panel — a resource is its id, so a second view of
         it cannot exist — and only within the grid: a float or the bottom
         panel is not somewhere a column is added beside. */
      if (!panel || !isGrid(panel.group) || panel.group.panels.length === 1) return
      panel.api.moveTo({ group: api.addGroup({ referenceGroup: panel.group, direction }) })
    },
    [panelFor]
  )

  const toggleMaximize = React.useCallback(
    (id?: string) => {
      const api = apiRef.current
      const panel = panelFor(id)
      if (!api || !panel) return
      if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
      else if (isGrid(panel.group)) api.maximizeGroup(panel)
    },
    [panelFor]
  )

  const toggleFullscreen = React.useCallback(
    (id?: string) => {
      const api = apiRef.current
      if (!api) return
      toggleThreadFullscreen(api, panelFor(id))
    },
    [panelFor]
  )

  /* Dockview's sashes take the mouse and nothing else, but `setSize` is a resize
     by any other name: along its parent's axis it moves the group's own edge,
     across it the branch the group sits in, so a nested split moves as well as
     a plain row. The arrow says where the divider goes — a pane with a
     neighbour that way grows toward it, one at the edge gives way and shrinks.
     With nothing on either side the key is declined, so ⌥⇧← still selects by
     word in a composer on a Mac when there is no split to resize. */
  const resizeActive = React.useCallback((key: string) => {
    const push = PUSH[key as keyof typeof PUSH]
    const api = apiRef.current
    const group = api?.activeGroup
    if (!push || !api || !group || !isGrid(group) || api.hasMaximizedGroup()) return false
    const [direction, opposite] = push
    const toward = api.adjacentGroupInDirection(group, direction)
    if (!toward && !api.adjacentGroupInDirection(group, opposite)) return false
    const horizontal = direction === "left" || direction === "right"
    const step = Math.round((horizontal ? api.width : api.height) * RESIZE_STEP)
    const delta = toward ? step : -step
    if (horizontal) group.api.setSize({ width: group.api.width + delta })
    else group.api.setSize({ height: group.api.height + delta })
  }, [])

  /* ── Moving the tab in front ──
     `moveTo` into the same strip re-opens the panel at the index it is given
     once it has been taken out, so `index` is where it ends up. A pin keeps its
     place at the front: a tab never crosses the line between the two kinds. */
  const moveTab = React.useCallback(
    (delta: -1 | 1) => {
      const panel = apiRef.current?.activePanel
      const group = panel?.group
      if (!panel || !group) return false
      const next = group.panels.indexOf(panel) + delta
      const over = group.panels[next]
      if (!over || isPanelPinned(panel.id) !== isPanelPinned(over.id)) return false
      /* A loose tab steps over a tab group's run whole, never into it. */
      const api = apiRef.current
      const index = api ? slotOutsideTabGroups(api, group, next, delta < 0 ? "before" : "after", panel.id) : next
      panel.api.moveTo({ group, index })
      return true
    },
    []
  )

  const sendTab = React.useCallback((direction: "left" | "right" | "up" | "down") => {
    const api = apiRef.current
    const group = api?.activeGroup
    const panel = group?.activePanel
    if (!api || !group || !panel || isNarrow() || !isGrid(group) || api.hasMaximizedGroup()) return false
    const toward = api.adjacentGroupInDirection(group, direction)
    const target = toward && api.groups.find((candidate) => candidate.id === toward.id)
    if (target) {
      panel.api.moveTo({ group: target })
      return true
    }
    // Nothing that way: split one off, unless this is the strip's only tab.
    if (group.panels.length < 2) return false
    const side = { left: "left", right: "right", up: "above", down: "below" } as const
    panel.api.moveTo({ group: api.addGroup({ referenceGroup: group, direction: side[direction] }) })
    return true
  }, [])

  const equalizePanes = React.useCallback(() => {
    const api = apiRef.current
    const group = api?.activeGroup
    if (api && group) equalizeAround(api, group)
  }, [])

  /* Focus walks the grid's panes, wrapping — a float is not a column. Declined
     with fewer than two, so ⌥←/→ stays the browser's Back and Forward until
     there is a split to walk. */
  const walkPanes = React.useCallback((forward: boolean) => {
    const api = apiRef.current
    if (!api || !isGrid(api.activeGroup) || api.groups.filter(isGrid).length < 2) return false
    if (forward) api.activateNext()
    else api.activatePrevious()
  }, [])

  /** Everything into one strip of the grid, in the order it is laid out — the
      floats and the bottom panel included, which is what a phone needs. The
      tab in front stays in front. */
  const stackAll = React.useCallback(() => {
    const api = apiRef.current
    const target = api && gridGroupOf(api)
    if (!api || !target) return
    silently(() => {
      for (const panel of [...api.panels]) {
        if (panel.group !== target) panel.api.moveTo({ group: target, skipSetActive: true })
      }
      if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
    })
  }, [silently])

  /** Presets are arrangements, not contents: nothing is opened or closed, only
      moved — stack everything, then deal the tabs round-robin into the
      preset's columns. */
  const applyPreset = React.useCallback(
    (preset: PresetId) => {
      const api = apiRef.current
      if (!api) return
      const active = api.activeGroup?.activePanel
      stackAll()
      const home = gridGroupOf(api)
      if (!home) return
      if (preset === "focus") {
        if (active) api.maximizeGroup(active)
        return
      }
      if (isNarrow()) return
      const panels = [...home.panels]
      const want = { columns: 2, rows: 2, columns3: 3, grid: 4 }[preset]
      const count = Math.min(want, panels.length)
      if (count < 2) return
      silently(() => {
        const groups = [home]
        const add = (referenceGroup: DockviewGroupPanel, direction: "right" | "below") =>
          groups.push(api.addGroup({ referenceGroup, direction }))
        if (preset === "rows") add(home, "below")
        else add(home, "right")
        if (preset === "columns3" && count > 2) add(groups[1], "right")
        if (preset === "grid" && count > 2) add(home, "below")
        if (preset === "grid" && count > 3) add(groups[1], "below")
        panels.forEach((panel, index) => {
          const group = groups[index % count]
          if (panel.group !== group) panel.api.moveTo({ group, skipSetActive: true })
        })
        /* `addGroup` halves its reference, so a third column lands at 50/25/25. */
        if (preset === "columns3" && count > 2)
          for (const group of groups) group.api.setSize({ width: api.width / 3 })
        active?.api.setActive()
      })
    },
    [silently, stackAll]
  )

  /* Reset means the arrangement, not the work: the panels that are open stay
     open and stack into one strip, and the debounced save writes that back. */
  const resetLayout = React.useCallback(() => stackAll(), [stackAll])

  /* A thread or a page comes back where it stood — its strip and its index,
     when that strip still exists — with its Back and Forward, the way a browser
     reopens a tab. Other kinds go through their own opener (a terminal's
     identity is its id, and its opener knows that). */
  const reopenClosed = React.useCallback(() => {
    const next = closedRef.current[0]
    if (!next) return
    closedRef.current = closedRef.current.slice(1)
    const api = apiRef.current
    if (api && (next.panel.kind === "chat" || next.panel.kind === "page")) {
      const strip = next.place && api.groups.find((group) => group.id === next.place?.group)
      const added = addTab(next.panel.kind === "chat" ? { kind: "chat", sessionId: next.panel.sessionId } : next.panel, {
        group: strip?.id,
        index: strip ? next.place?.index : undefined,
        history: next.history,
      })
      added?.api.setActive()
      return
    }
    openPanel(next.panel, { newTab: true })
  }, [openPanel, addTab])

  /* ── Pinning ──
     Ours, not dockview's: its PinnedTabs is an enterprise module and inert in
     this build (`lib/workspace/panel-pins.ts`). What the dock adds is putting
     the tab where a pinned tab belongs — pinned tabs keep their relative order
     at the front of the strip, so pinning a second does not jump the first. */
  const togglePin = React.useCallback(
    (id: string) => {
      const panel = findPanel(id)
      if (!panel || !togglePanelPin(id)) return
      const pins = pinnedPanels()
      const ahead = panel.group.panels.filter((candidate) => candidate.id !== id && pins.has(candidate.id)).length
      if (panel.group.panels.indexOf(panel) !== ahead)
        panel.api.moveTo({ group: panel.group, index: ahead, skipSetActive: true })
    },
    [findPanel]
  )

  const isPinned = React.useCallback((id: string) => isPanelPinned(id), [])

  /* ── Its own window ──
     A sent thread opens as the whole app in a window of its own (its own dock,
     sidebar and socket; `lib/popout.ts` scopes its layout): Dockview's popout
     reparents the panel's DOM into a bare `popout.html` while this window's
     React tree keeps rendering it, so the window held one tab and nothing
     else, and every ResizeObserver/rAF the transcript is measured by belonged
     to *this* document — it drew nothing until a resize made Dockview lay the
     other window out. Every other panel (and a draft, which has no row a
     second window could load) keeps Dockview's popout. A *user gesture* only:
     `window.open` off one is a popup, and a browser blocks it — which is also
     why a popped-out panel comes home rather than reopening on the next load
     (`dockPopouts`). */
  const popoutPanel = React.useCallback(
    async (id?: string) => {
      const api = apiRef.current
      const panel = panelFor(id)
      if (!api || !panel) return false
      const descriptor = descriptorOf(panel)
      if (descriptor?.kind === "chat") {
        const { sessionId } = descriptor
        const meta = store.getState().sessions.find((session) => session.id === sessionId)
        if (meta && !meta.draft) {
          if (window.desktop?.openThreadWindow) return window.desktop.openThreadWindow(sessionId)
          const url = `${threadPath(sessionId)}?popout=1&windowId=${uuid()}`
          return !!window.open(url, "_blank", "popup,width=1100,height=820")
        }
      }
      try {
        return await api.addPopoutGroup(panel, { popoutUrl: `${import.meta.env.BASE_URL}popout.html` })
      } catch (error) {
        console.warn("Could not open the panel in its own window", error)
        return false
      }
    },
    [panelFor, store]
  )

  /* Floating is the same move without a window. Toggling back docks it into
     the grid, which is the only way out that does not close the panel. */
  const toggleFloat = React.useCallback(
    (id?: string) => {
      const api = apiRef.current
      const panel = panelFor(id)
      if (!api || !panel) return
      if (panel.group.api.location.type === "floating") {
        const home = gridGroupOf(api)
        panel.api.moveTo({ group: home ?? api.addGroup() })
        return
      }
      api.addFloatingGroup(panel)
    },
    [panelFor]
  )

  /* ── Tab groups ──
     Dockview's own, one strip each. What it cannot do is close through our
     guard, so the chip's Close comes here (`dock-surface.tsx`). */
  const addToTabGroup = React.useCallback(
    (id: string, tabGroupId: string | null): string | null => {
      const api = apiRef.current
      const panel = findPanel(id)
      if (!api || !panel) return null
      const groupId = panel.group.id
      const target =
        tabGroupId ??
        api.createTabGroup({ groupId, color: freeColour(api, [panel.group]), componentParams: { autoName: true } }).id
      api.addPanelToTabGroup({ groupId, tabGroupId: target, panelId: id })
      return target
    },
    [findPanel]
  )

  const suggestTabGroupName = React.useCallback(
    (groupId: string, tabGroupId: string): string => {
      const api = apiRef.current
      const tabGroup = api?.getTabGroups({ groupId }).find((candidate) => candidate.id === tabGroupId)
      return api && tabGroup ? suggestGroupName(api, tabGroup.panelIds, projectOf, projectName) : ""
    },
    [projectOf, projectName]
  )

  const groupByProject = React.useCallback(
    (groupId?: string) => {
      const api = apiRef.current
      if (!api) return
      const strips = groupId ? api.groups.filter((group) => group.id === groupId) : api.groups
      for (const strip of strips) groupStripByProject(api, strip, projectOf, projectName, TAB_GROUP_COLORS)
    },
    [projectOf, projectName]
  )

  const removeFromTabGroup = React.useCallback(
    (id: string) => {
      const panel = findPanel(id)
      if (panel) apiRef.current?.removePanelFromTabGroup({ groupId: panel.group.id, panelId: id })
    },
    [findPanel]
  )

  const tabGroupsBeside = React.useCallback(
    (id: string): { groups: TabGroupRow[]; current?: string } => {
      const api = apiRef.current
      const panel = findPanel(id)
      if (!api || !panel) return { groups: [] }
      const groupId = panel.group.id
      return {
        groups: api.getTabGroups({ groupId }).map((tabGroup) => ({
          id: tabGroup.id,
          label: tabGroup.label || UNTITLED,
          hint: tabGroup.panelIds
            .map((panelId) => api.getPanel(panelId)?.title ?? "")
            .filter(Boolean)
            .join(", "),
        })),
        current: api.getTabGroupForPanel({ groupId, panelId: id })?.id,
      }
    },
    [findPanel]
  )

  const closeTabGroup = React.useCallback(
    (groupId: string, tabGroupId: string) => {
      const api = apiRef.current
      const tabGroup = api?.getTabGroups({ groupId }).find((candidate) => candidate.id === tabGroupId)
      return closeEach(
        (tabGroup?.panelIds ?? []).flatMap((id) => {
          const panel = api?.getPanel(id)
          return panel ? [panel] : []
        })
      )
    },
    [closeEach]
  )

  /* ── The bottom panel ──
     `revealEdgeGroupWithData` is dockview's create-or-fill: the first move
     makes the edge group (flagged to go away with its last panel), later ones
     add a tab to it. It is created collapsed, so it is expanded here — a panel
     you sent somewhere should be where you can see it — with its strip on top,
     where every other strip in the app is. */
  const moveToBottom = React.useCallback(
    (id: string) => {
      const api = apiRef.current
      const panel = findPanel(id)
      if (!api || !panel || panel.group.api.location.type === "edge" || isNarrow()) return
      api.revealEdgeGroupWithData("bottom", { groupId: panel.group.id, panelId: id })
      const bottom = api.getEdgeGroup("bottom")
      bottom?.setHeaderPosition("top")
      bottom?.expand()
      panel.api.setActive()
    },
    [findPanel]
  )

  const moveToMain = React.useCallback(
    (id: string) => {
      const api = apiRef.current
      const panel = findPanel(id)
      const home = api && gridGroupOf(api)
      if (panel && home && panel.group !== home) panel.api.moveTo({ group: home })
    },
    [findPanel]
  )

  const isInBottom = React.useCallback(
    (id: string) => findPanel(id)?.group.api.location.type === "edge",
    [findPanel]
  )

  const toggleBottom = React.useCallback(() => {
    const bottom = apiRef.current?.getEdgeGroup("bottom")
    if (!bottom) return false
    if (bottom.isCollapsed()) bottom.expand()
    else bottom.collapse()
    return true
  }, [])

  /* ── Named layouts ──
     `toJSON` is the whole dock — contents, arrangement, floats, tab groups and
     the bottom panel — so a saved layout is taken and given back in one piece,
     silently: every panel it replaces is the dock rebuilding itself, not the
     user closing anything. */
  const saveLayoutAs = React.useCallback((name: string) => {
    const api = apiRef.current
    return api ? saveNamedLayout(serverIdRef.current ?? "none", name, api.toJSON()) : null
  }, [])

  const applySavedLayout = React.useCallback(
    (id: string) => {
      const api = apiRef.current
      const saved = readSavedLayout(serverIdRef.current ?? "none", id)
      if (!api || !saved) return
      try {
        silently(() => api.fromJSON(saved))
      } catch (error) {
        /* The panels were pruned on the way out, so a throw here is the grid
           itself. Leave the dock that works alone. */
        console.warn("Could not apply the saved layout", error)
      }
    },
    [silently]
  )

  const deleteSavedLayout = React.useCallback((id: string) => {
    forgetSavedLayout(serverIdRef.current ?? "none", id)
  }, [])

  const savedLayouts = React.useCallback(() => listSavedLayouts(serverIdRef.current ?? "none"), [])

  const registerCloseGuard = React.useCallback((id: string, guard: CloseGuard) => {
    guardsRef.current.set(id, guard)
    return () => {
      if (guardsRef.current.get(id) === guard) guardsRef.current.delete(id)
    }
  }, [])

  const listPanels = React.useCallback(
    () =>
      (apiRef.current?.panels ?? []).flatMap((panel) => {
        const descriptor = descriptorOf(panel)
        return descriptor
          ? [{ id: panel.id, panel: descriptor, title: panel.title ?? PANEL_SPECS[descriptor.kind].defaultTitle }]
          : []
      }),
    []
  )

  const isPanelOpen = React.useCallback((id: string) => !!findPanel(id), [findPanel])
  const hasClosedPanels = React.useCallback(() => closedRef.current.length > 0, [])

  const prunePanels = React.useCallback(
    (live: { sessions: Iterable<string>; projects: Iterable<string> }, foreign?: (panel: PanelDescriptor) => string | null) => {
      const api = apiRef.current
      if (!api) return
      const serverId = serverIdRef.current ?? "none"
      const sessions = new Set(live.sessions)
      const projects = new Set(live.projects)
      const filed = new Map<string, PanelDescriptor[]>()
      /* An empty project list is indistinguishable from one that has not loaded,
         and pruning on it would close every project panel on a slow boot. */
      const pruneProjects = projects.size > 0
      silently(() => {
        for (const panel of [...api.panels]) {
          const descriptor = descriptorOf(panel)
          const gone = !descriptor
            ? true
            : descriptor.kind === "chat"
              ? !sessions.has(descriptor.sessionId)
              : /* Boards are the server's, not a project's, and a page is a
                   route — nothing in a prune of sessions and projects can say
                   either is stale. */
                descriptor.kind === "tasks" || descriptor.kind === "page" || !pruneProjects
                ? false
                : !projects.has(descriptor.projectId)
          /* Not gone, but another space's: closed here and owed there. */
          const owner = !gone && descriptor ? foreign?.(descriptor) : null
          if (owner && descriptor) filed.set(owner, [...(filed.get(owner) ?? []), descriptor])
          /* A pruned panel takes its guard and pin with it, or they would veto
             or pin a future panel that reuses the id. */
          if (gone || owner) {
            guardsRef.current.delete(panel.id)
            forgetPanelPin(panel.id)
            api.removePanel(panel)
          }
        }
      })
      for (const [space, panels] of filed) stashPanels(serverId, space, panels)
    },
    [silently]
  )

  /* ── The strip's own keys ──
     The digits, the walk and the close read the strip in front of you and
     nothing wider — on a split, one column of it. */
  const activeStrip = React.useCallback(() => {
    const api = apiRef.current
    return api?.activeGroup ?? api?.groups[0]
  }, [])

  const setTabIndex = React.useCallback(
    (index: number) => {
      activeStrip()?.panels[index]?.api.setActive()
    },
    [activeStrip]
  )

  const cycleTab = React.useCallback(
    (delta: number) => {
      const group = activeStrip()
      const panels = group?.panels ?? []
      if (panels.length < 2) return
      const current = group?.activePanel
      const index = current ? panels.indexOf(current) : 0
      /* Wrapping, and `%` after a `+ length` because a negative delta on the
         first tab is the whole point of walking backwards. */
      panels[(index + delta + panels.length) % panels.length]?.api.setActive()
    },
    [activeStrip]
  )

  const closeActiveTab = React.useCallback(async () => {
    const panel = activeStrip()?.activePanel
    if (panel) await removeWithGuard(panel)
  }, [activeStrip, removeWithGuard])

  /**
   * Swap the dock to another space's tabs.
   *
   * The outgoing layout is filed under the space it was in — under `from`
   * explicitly, because by the time this runs the active space has already
   * moved, and `saveLayout` would otherwise write it under the new one. The
   * debounced save is cancelled first for the same reason. The very first
   * resolution (`from` null: no space was chosen when the dock loaded) is not a
   * switch at all — whatever is on screen is adopted under the space it landed
   * in, so choosing a space on an existing install keeps its tabs.
   */
  const switchSpace = React.useCallback(
    (from: string | null, to: string | null) => {
      const api = apiRef.current
      if (!api) return
      const serverId = serverIdRef.current ?? "none"
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = undefined
      heldSpaceRef.current = to ?? ""
      const outgoing = api.toJSON()
      /* Tabs a prune filed under this space while another was in front. Opened
         through the ordinary door so they land where a new tab lands. */
      const owed = () => {
        for (const panel of takeStashedPanels(serverId, to ?? "")) openPanel(panel, { newTab: true })
      }
      if (!from) {
        saveLayout(serverId, outgoing, to ?? "")
        owed()
        return
      }
      saveLayout(serverId, outgoing, from)
      const next = loadLayout(serverId, to ?? "")
      silently(() => {
        try {
          if (next) api.fromJSON(next)
          else api.clear()
        } catch (error) {
          console.warn("Could not apply the workspace layout for that space", error)
          api.clear()
        }
      })
      owed()
      /* The front tab writes the URL only when it has a route (a terminal has
         none), and a URL still naming the last space's thread pulls a reload
         back there. Point it at a tab this space holds; an empty dock is the
         console's (`dock-surface.tsx`). */
      const routes = api.panels.map(routeOf).filter((path): path is string => !!path)
      if (routes[0] && !routes.includes(location.pathname + location.search))
        navigateTo(routes[0], { replace: true })
    },
    [silently, openPanel]
  )

  /** "Open to the side", asked from outside the dock: a column beside the strip
      in front. A phone folds it back into that strip, which is the tab the same
      menu row would have opened — so the row is not offered there. */
  const openBesideInFront = React.useCallback(
    (path: string) => openRoute(path, { side: "right" }),
    [openRoute]
  )

  const cleanupRef = React.useRef<(() => void) | null>(null)

  const onReady = React.useCallback(
    (api: DockviewApi) => {
      apiRef.current = api
      /* A second ready is StrictMode's double mount in development (a theme
         change is `updateOptions`, not a remount): dispose the previous run's
         listeners or every save and every route sync fires twice. */
      cleanupRef.current?.()

      const serverId = serverIdRef.current ?? "none"
      const saved = loadLayout(serverId)
      heldSpaceRef.current = loadActiveSpace(serverId) ?? ""
      if (saved) {
        try {
          silently(() => api.fromJSON(saved))
        } catch (error) {
          /* Pruning already dropped every panel this build cannot parse, so a
             throw here is the grid itself. Start clean rather than dead. */
          console.warn("Could not restore the workspace layout", error)
          silently(() => api.clear())
        }
      }

      /* The sidebar's thread rows are derived from the dock, never from a
         second route-based copy: open tabs and the active chat are published
         on layout changes and once for what restore put back. */
      const publishOpenThreads = () => setOpenThreads(openChatThreads(api.panels))
      const publishActiveChat = (panel: IDockviewPanel | undefined) => {
        const descriptor = panel ? descriptorOf(panel) : null
        setActiveChat(descriptor?.kind === "chat" ? descriptor.sessionId : null)
        setRouteless(!!panel && !routeOf(panel))
      }
      const publishDockState = () => {
        publishOpenThreads()
        publishActiveChat(api.activeGroup?.activePanel)
      }
      publishDockState()
      setNewTabHandler(openTab)
      setBesideHandler(openBesideInFront)

      const flushSave = () => {
        if (saveTimerRef.current === undefined) return
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = undefined
        const layout = api.toJSON()
        const space = heldSpaceRef.current
        saveLayout(serverId, layout, space)
      }
      const disposables = [
        api.onDidAddPanel(publishDockState),
        api.onDidRemovePanel(publishDockState),
        /* A tab's history is its panel's: every door that removes one (a close
           reads it first, a replace has already handed it on) lets it go here.
           A move between strips is not a removal — dockview runs it under a
           lock that raises no remove. */
        api.onDidRemovePanel((panel) => forgetHistory(panel.id)),
        api.onDidMovePanel(publishDockState),
        api.onDidActivePanelChange(({ panel }) => {
          publishActiveChat(panel)
          followActive(panel)
        }),
        /* Focus moving to another group — a click in its content, a split pane
           taken — is a change of the tab in front even though no tab changed
           in its own strip, and the sidebar (settings or threads) follows the
           route the focused tab writes. */
        api.onDidActiveGroupChange(() => {
          const panel = api.activeGroup?.activePanel
          publishActiveChat(panel)
          followActive(panel)
        }),
        /* A layout change is raised after the panels list has settled, and it
           covers tab-group changes too (dockview folds them into it). */
        api.onDidLayoutChange(() => {
          publishOpenThreads()
          clearTimeout(saveTimerRef.current)
          saveTimerRef.current = setTimeout(flushSave, SAVE_DEBOUNCE_MS)
        }),
      ]

      /* ── Tab groups that keep themselves ──
         A group the harness made keeps its name read off its tabs
         (`autoName`), and with "Group tabs by project" on, a tab that lands in
         a strip is filed into its project's group. A microtask later, so a
         burst (a restore, a move that removes then adds) is read once settled,
         and never while a layout is being restored. */
      let tidyQueued = false
      /* The project pass joining tabs is ours, never a drop's. */
      let filing = false
      /* The tab in the hand, from its drag's start to its end. Dockview clears
         its own drag data inside the drop, before the join is announced, so
         the join below cannot ask it. Both events on the document: a drag
         that ends in another strip, or outside any, still ends here. With it,
         the tab group it was lifted from: dockview's drop takes a tab out and
         puts it back, so a member reordered inside its own run rejoins it, and
         that is a reorder, not a join. */
      let dragging: { panelId: string; from?: string } | null = null
      const onDragStart = () => {
        const data = getPanelData()
        const panel = data?.panelId ? api.getPanel(data.panelId) : undefined
        dragging = panel
          ? { panelId: panel.id, from: api.getTabGroupForPanel({ groupId: panel.group.id, panelId: panel.id })?.id }
          : null
      }
      const onDragEnd = () => {
        dragging = null
      }
      document.addEventListener("dragstart", onDragStart)
      document.addEventListener("dragend", onDragEnd)
      const tidy = () => {
        if (tidyQueued) return
        tidyQueued = true
        queueMicrotask(() => {
          tidyQueued = false
          if (silentRef.current > 0 || apiRef.current !== api) return
          if (layoutOptionsNow().autoGroupTabs) {
            filing = true
            try {
              groupByProject()
            } finally {
              filing = false
            }
          }
          for (const strip of api.groups) {
            for (const tabGroup of api.getTabGroups({ groupId: strip.id })) {
              if (!hasAutoName(tabGroup)) continue
              const name = suggestGroupName(api, tabGroup.panelIds, projectOf, projectName)
              if (name !== tabGroup.label) tabGroup.setLabel(name)
            }
          }
        })
      }
      disposables.push(
        api.onDidAddPanel(tidy),
        api.onDidRemovePanel(tidy),
        api.onDidMovePanel(tidy),
        api.onDidRemovePanelFromTabGroup(tidy),
        /* A tab of another project joined a project's group by hand: the group
           is the person's from here on, or the next pass would pull it out. */
        api.onDidAddPanelToTabGroup(({ tabGroup, panelId: added }) => {
          /* A tab dropped among a group's tabs is joined to it by dockview's
             own drop. Joining is said by name — the tab's menu, opening beside
             a grouped tab — so a drag's join is taken back and the tab stands
             at the run's nearer edge — undone a microtask later, outside
             dockview's own mutation. */
          if (!filing && dragging?.panelId === added && dragging.from !== tabGroup.id) {
            queueMicrotask(() => {
              const panel = api.getPanel(added)
              if (!panel || !tabGroup.containsPanel(added)) return
              const strip = panel.group
              api.removePanelFromTabGroup({ groupId: strip.id, panelId: added })
              const at = strip.panels.indexOf(panel)
              const slot = slotOutsideTabGroups(api, strip, at, "nearest", added)
              if (slot !== at) panel.api.moveTo({ group: strip, index: slot })
            })
            return
          }
          const project = autoProjectOf(tabGroup)
          const panel = api.getPanel(added)
          const descriptor = panel ? descriptorOf(panel) : null
          if (project && descriptor && projectOf(descriptor) !== project) releaseTabGroup(tabGroup)
          tidy()
        }),
        api.onDidLayoutFromJSON(tidy)
      )
      tidyRef.current = tidy

      /* A split is an even split, and a double-click on a divider evens its row
         out again (`dock-sizes.ts`). Not while a layout is being restored. */
      const stopSplits = watchSplits(api, () => silentRef.current > 0)

      /* The debounce is a window a reload can land in: a tab closed and the
         page reloaded inside 300ms came back. Written on the way out instead. */
      window.addEventListener("pagehide", flushSave)

      cleanupRef.current = () => {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = undefined
        window.removeEventListener("pagehide", flushSave)
        document.removeEventListener("dragstart", onDragStart)
        document.removeEventListener("dragend", onDragEnd)
        stopSplits()
        tidyRef.current = null
        disposables.forEach((disposable) => disposable.dispose())
        setNewTabHandler(null)
        setBesideHandler(null)
        setActiveChat(null)
        setRouteless(false)
      }
    },
    [silently, openTab, openBesideInFront, groupByProject, projectOf, projectName]
  )

  /* Digits count the tabs in the strip you are looking at. Bound through
     `use-hotkey` so a dialog or the slash menu can out-rank it. */
  useHotkey("mod+1 mod+2 mod+3 mod+4 mod+5 mod+6 mod+7 mod+8 mod+9", (event) => {
    const index = Number(event.key) - 1
    if (!activeStrip()?.panels[index]) return
    event.preventDefault()
    setTabIndex(index)
  })

  /* ⌘W is never the close chord — Electron gives it to close-window — which is
     why the table binds Alt+W (`lib/shortcuts.ts`). */
  useShortcut("nextTab", () => cycleTab(1))
  useShortcut("prevTab", () => cycleTab(-1))
  useShortcut("closeTab", () => void closeActiveTab())
  useShortcut("splitRight", () => splitActive("right"))
  useShortcut("splitDown", () => splitActive("below"))
  useShortcut("fillPanel", () => toggleMaximize())
  useShortcut("fullscreen", () => toggleFullscreen())
  useShortcut("nextPane", () => walkPanes(true))
  useShortcut("prevPane", () => walkPanes(false))
  useShortcut("resizePane", (event) => resizeActive(event.key), { allowRepeat: true })
  useShortcut("moveTab", (event) => moveTab(event.key === "PageUp" ? -1 : 1), { allowRepeat: true })
  useShortcut("sendTab", (event) => sendTab(event.key.replace("Arrow", "").toLowerCase() as "left" | "right" | "up" | "down"))
  useShortcut("equalizePanes", () => equalizePanes())
  useShortcut("reopenPanel", () => reopenClosed())
  /* Declined when the tab has nowhere to go, so the key is the browser's again. */
  useShortcut("tabBack", () => goBack())
  useShortcut("tabForward", () => goForward())

  React.useEffect(
    () => () => {
      cleanupRef.current?.()
      cleanupRef.current = null
      apiRef.current = null
    },
    []
  )

  const controller = React.useMemo(
    () => ({
      apiRef,
      onReady,
      openPanel,
      openChat,
      openPage,
      navigateActive,
      openTab,
      openRoute,
      goBack,
      goForward,
      tabHistory,
      focusPanel,
      closePanel,
      closeOthers,
      closeToTheRight,
      closeGroup,
      splitActive,
      toggleMaximize,
      toggleFullscreen,
      moveTab,
      sendTab,
      equalizePanes,
      stackAll,
      resetLayout,
      reopenClosed,
      applyPreset,
      popoutPanel,
      toggleFloat,
      togglePin,
      isPinned,
      saveLayoutAs,
      applySavedLayout,
      deleteSavedLayout,
      savedLayouts,
      registerCloseGuard,
      listPanels,
      isPanelOpen,
      hasClosedPanels,
      activeDescriptor,
      prunePanels,
      switchSpace,
      setTabIndex,
      cycleTab,
      closeActiveTab,
      addToTabGroup,
      removeFromTabGroup,
      tabGroupsBeside,
      closeTabGroup,
      suggestTabGroupName,
      groupByProject,
      moveToBottom,
      moveToMain,
      isInBottom,
      toggleBottom,
    }),
    [
      onReady,
      openPanel,
      openChat,
      openPage,
      navigateActive,
      openTab,
      openRoute,
      goBack,
      goForward,
      tabHistory,
      focusPanel,
      closePanel,
      closeOthers,
      closeToTheRight,
      closeGroup,
      splitActive,
      toggleMaximize,
      toggleFullscreen,
      moveTab,
      sendTab,
      equalizePanes,
      stackAll,
      resetLayout,
      reopenClosed,
      applyPreset,
      popoutPanel,
      toggleFloat,
      togglePin,
      isPinned,
      saveLayoutAs,
      applySavedLayout,
      deleteSavedLayout,
      savedLayouts,
      registerCloseGuard,
      listPanels,
      isPanelOpen,
      hasClosedPanels,
      activeDescriptor,
      prunePanels,
      switchSpace,
      setTabIndex,
      cycleTab,
      closeActiveTab,
      addToTabGroup,
      removeFromTabGroup,
      tabGroupsBeside,
      closeTabGroup,
      suggestTabGroupName,
      groupByProject,
      moveToBottom,
      moveToMain,
      isInBottom,
      toggleBottom,
    ]
  )
  /* What the workspace can do, offered to agents for as long as it is mounted. */
  useDockTools(controller)
  return controller
}

export type { DockviewApi }
