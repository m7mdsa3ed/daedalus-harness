/* ── The Source Control dock ──
   Sublime Merge's panes as dockview's: Locations, History, Files and Diff each
   a panel with a tab, so any of them can be hidden (the tab's ✕, or the Panels
   menu), dragged beside or into another, and resized - and the arrangement is
   kept. What the panes *show* is `GitWorkspace`'s: it builds each one as a node
   and hands them down, because every pane reads the same selection (which
   commit, which file) and a dock cannot own that.

   Locations is the one pane that is not in the grid: it is dockview's left
   edge group, a column of its own that collapses to a rail at the far left
   and opens back to the width it had. Branches and stashes are visited, not
   read, so they give their width back to the diff between visits.

   It is the thread dock's recipe one level in: the same `.dock-nested` surface,
   flush panes meeting at a hairline under underlined titles, and
   its own closed world (nothing crosses into or out of it), and on a phone-wide
   panel every pane is a tab in one group, since a split has no room there. */
import * as React from "react"
import {
  DockviewReact,
  themeAbyss,
  themeLight,
  type DockviewApi,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
} from "dockview-react"
import { FileDiffIcon, FilesIcon, HistoryIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, XIcon, type LucideIcon } from "lucide-react"

import { watchSashReset } from "@/components/workspace/dock-sizes"
import { keepInStep } from "@/components/workspace/dock-step"
import { PanelContainer } from "@/components/workspace/panel-container"
import { TabControl } from "@/components/workspace/tab-control"
import { useIsNarrow } from "@/hooks/use-device"
import { saveScmLayout, savedScmLayout, SCM_PANES, type ScmPaneId } from "@/lib/workspace/scm-dock"
import { useTheme } from "@/lib/theme"
import { useTabGlide } from "@/lib/workspace/tab-glide"
import { cn } from "@/lib/utils"

const TITLE = Object.fromEntries(SCM_PANES.map((pane) => [pane.id, pane.title])) as Record<ScmPaneId, string>

type GridPaneId = Exclude<ScmPaneId, "locations">

const ICON: Partial<Record<ScmPaneId, LucideIcon>> = { files: FilesIcon, history: HistoryIcon, diff: FileDiffIcon }

/* Which grid pane opens where, and how big. The changes are what the panel is
   for, so the diff takes the room: a full-height pane filling everything right
   of a narrow column, the files on top of that column and History under them.
   Order matters: the diff goes in first so every other pane is cut from its side.
   A pane with no grid neighbour is placed at the grid's root, never left to
   dockview's default, which is the active group - and that can be the
   Locations column, which would swallow it as a tab. */
const ROOT = { direction: "right" } as const
const OPEN_AT: Record<GridPaneId, (api: DockviewApi) => Parameters<DockviewApi["addPanel"]>[0]["position"]> = {
  diff: (api) => (api.getPanel("files") ? { referencePanel: "files", direction: "right" } : api.getPanel("history") ? { referencePanel: "history", direction: "right" } : ROOT),
  files: (api) => (api.getPanel("history") ? { referencePanel: "history", direction: "above" } : api.getPanel("diff") ? { referencePanel: "diff", direction: "left" } : ROOT),
  history: (api) => (api.getPanel("files") ? { referencePanel: "files", direction: "below" } : api.getPanel("diff") ? { referencePanel: "diff", direction: "left" } : ROOT),
}
const SIZE: Partial<Record<GridPaneId, { initialWidth?: number; initialHeight?: number }>> = {
  files: { initialWidth: 300 },
  history: { initialHeight: 220 },
}

/* The Locations column. `autoReveal` tears the edge group down with its last
   panel, so hiding Locations leaves no empty rail behind. */
const LOCATIONS_EDGE = { id: "scm-locations", initialSize: 220, minimumSize: 160, maximumSize: 420, autoReveal: true }

function open(api: DockviewApi, id: ScmPaneId) {
  const existing = api.getPanel(id)
  if (existing) return existing.api.setActive()
  if (id === "locations") {
    const edge = api.getEdgeGroup("left") ?? api.addEdgeGroup("left", LOCATIONS_EDGE)
    api.addPanel({ id, component: id, title: TITLE[id], position: { referenceGroup: edge.id } })
    /* Asking for Locations is asking to see it, not to get its rail back. */
    edge.expand()
    return
  }
  api.addPanel({ id, component: id, title: TITLE[id], position: OPEN_AT[id](api), ...SIZE[id] })
}

function buildDefault(api: DockviewApi) {
  api.clear()
  /* Locations first: its column is cut from the whole width, so the grid the
     rest are sized in is the one they will live in. */
  for (const id of ["locations", "diff", "files", "history"] as const) open(api, id)
  api.getPanel("files")?.api.setActive()
}

/** Every pane a tab of one group - a split has no room in a narrow panel. */
function stack(api: DockviewApi) {
  for (const { id } of SCM_PANES) if (!api.getPanel(id)) open(api, id)
  const home = api.getPanel("files")?.group ?? api.groups[0]
  if (!home) return
  for (const panel of api.panels) if (panel.group !== home) panel.api.moveTo({ group: home })
  api.getPanel("files")?.api.setActive()
}

/** The nodes `GitWorkspace` builds, one per pane. */
const PanesContext = React.createContext<Record<ScmPaneId, React.ReactNode> | null>(null)

/** The one close door, so a tab's own ✕ hides its pane like the Panes menu
    does. A tab is drawn by dockview, outside the component that owns the dock's
    scope, so the door reaches it through context. */
const CloseContext = React.createContext<((id: ScmPaneId) => void) | null>(null)

function Pane({ api }: IDockviewPanelProps) {
  const panes = React.useContext(PanesContext)
  /* An edge group sits outside the grid, so no dockview seam is drawn between them. */
  const edge = useGroupState(api, () => api.group.api.location.type === "edge")
  return (
    <PanelContainer>
      <div className={cn("flex h-full min-h-0 flex-col", edge && "border-r")}>{panes?.[api.id as ScmPaneId]}</div>
    </PanelContainer>
  )
}

const components = Object.fromEntries(SCM_PANES.map((pane) => [pane.id, Pane])) as Record<ScmPaneId, typeof Pane>

/** Re-read `read` whenever the panel's group moves, changes location or
    collapses - the three things that decide how its tab is drawn. */
function useGroupState<T>(api: IDockviewPanelHeaderProps["api"], read: () => T): T {
  const [, bump] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    let inner = [api.group.api.onDidCollapsedChange(bump), api.group.api.onDidLocationChange(bump)]
    const moved = api.onDidGroupChange(() => {
      inner.forEach((sub) => sub.dispose())
      inner = [api.group.api.onDidCollapsedChange(bump), api.group.api.onDidLocationChange(bump)]
      bump()
    })
    return () => {
      moved.dispose()
      inner.forEach((sub) => sub.dispose())
    }
  }, [api])
  return read()
}

/** The tab, in one of two shapes: a strip tab in the grid, and the rail an
    edge group stands on (Locations at the left), whose click is the collapse. */
function ScmTab(props: IDockviewPanelHeaderProps) {
  const edge = useGroupState(props.api, () => props.api.group.api.location.type === "edge")
  return edge ? <RailTab {...props} /> : <StripTab {...props} />
}

/* Dockview's own tab click already folds an edge group open and shut; a
   keyboard has only Enter/Space on the focused tab, which dockview spends on
   `setActive` - so the key is listened for on the tab element itself, the only
   target that event has. */
function RailTab({ api }: IDockviewPanelHeaderProps) {
  const ref = React.useRef<HTMLDivElement>(null)
  const collapsed = useGroupState(api, () => api.group.api.isCollapsed())
  React.useEffect(() => {
    const tab = ref.current?.closest<HTMLElement>(".dv-tab")
    if (!tab) return
    tab.setAttribute("aria-expanded", String(!collapsed))
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return
      const group = api.group.api
      if (group.isCollapsed()) group.expand()
      else group.collapse()
    }
    tab.addEventListener("keydown", onKey)
    return () => tab.removeEventListener("keydown", onKey)
  }, [api, collapsed])
  const verb = collapsed ? "Show" : "Collapse"
  const Icon = collapsed ? PanelLeftOpenIcon : PanelLeftCloseIcon
  return (
    <div
      ref={ref}
      data-collapsed={collapsed || undefined}
      title={`${verb} ${api.title}`}
      className="flex items-center gap-2 py-2.5 text-xs font-medium text-foreground data-[collapsed]:text-muted-foreground hover:text-foreground"
    >
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span>{api.title}</span>
    </div>
  )
}

/** The inner tab: the thread dock's (`.dock-tab`, underlined in front), with a
    ✕ over the title's end - hiding is closing. */
function StripTab({ api }: IDockviewPanelHeaderProps) {
  const close = React.useContext(CloseContext)
  const active = React.useSyncExternalStore(
    (onChange) => {
      const sub = api.onDidActiveChange(onChange)
      return () => sub.dispose()
    },
    () => api.isActive,
    () => api.isActive
  )
  const ref = React.useRef<HTMLDivElement>(null)
  useTabGlide(ref, active)
  const Icon = ICON[api.id as ScmPaneId]
  const hide = () => {
    if (close) close(api.id as ScmPaneId)
    else api.close()
  }
  return (
    <div
      ref={ref}
      data-active={active || undefined}
      className={cn(
        "dock-tab relative flex h-full w-full min-w-0 items-center gap-2 px-3 text-xs leading-4 font-medium",
        active ? "text-foreground" : "text-muted-foreground hover:text-foreground"
      )}
      onKeyDown={(event) => {
        if (event.key === "Delete" || event.key === "Backspace") hide()
      }}
    >
      {Icon && (
        <span data-tab-mark aria-hidden className="flex shrink-0 items-center">
          <Icon className="size-3.5" />
        </span>
      )}
      <span data-tab-title className="flex min-w-0 flex-1 flex-col justify-center">
        <span className="min-w-0 truncate">{api.title}</span>
      </span>
      <span data-tab-controls className="absolute inset-y-0 right-(--frame-p) flex items-center">
        <TabControl data-tab-action="close" label={`Hide ${api.title}`} icon={XIcon} onClick={hide} />
      </span>
    </div>
  )
}

export interface ScmDockControls {
  openIds: ScmPaneId[]
  /** Show or hide a pane. */
  toggle: (id: ScmPaneId) => void
  reset: () => void
}

export function ScmDock({ panes, onControls }: { panes: Record<ScmPaneId, React.ReactNode>; onControls?: (controls: ScmDockControls) => void }) {
  const { resolved } = useTheme()
  const root = React.useRef<HTMLDivElement>(null)
  const narrow = useIsNarrow(root)
  const narrowRef = React.useRef(narrow)
  narrowRef.current = narrow
  const [api, setApi] = React.useState<DockviewApi | null>(null)
  /* Which panes are open - re-read on every add and remove, for the menu. */
  const openKey = React.useSyncExternalStore(
    (onChange) => {
      if (!api) return () => {}
      const subs = [api.onDidAddPanel(onChange), api.onDidRemovePanel(onChange)]
      return () => subs.forEach((sub) => sub.dispose())
    },
    () => (api ? api.panels.map((panel) => panel.id).sort().join(",") : ""),
    () => ""
  )
  const openIds = React.useMemo(() => (openKey ? (openKey.split(",") as ScmPaneId[]) : []), [openKey])

  /* One close door, so every ✕ closes through it. */
  const close = React.useCallback((api: DockviewApi, id: ScmPaneId) => {
    api.getPanel(id)?.api.close()
  }, [])

  /* The strip tab's own ✕, for the header dockview draws outside this component. */
  const closeTab = React.useCallback(
    (id: ScmPaneId) => {
      if (api) close(api, id)
    },
    [api, close]
  )

  React.useEffect(() => {
    if (!api || !onControls) return
    onControls({
      openIds,
      toggle: (id) => {
        const existing = api.getPanel(id)
        if (existing) close(api, id)
        else {
          open(api, id)
          api.getPanel(id)?.api.setActive()
        }
      },
      reset: () => {
        saveScmLayout(null)
        if (narrowRef.current) stack(api)
        else buildDefault(api)
      },
    })
  }, [api, openIds, onControls, close])

  const restore = React.useCallback((next: DockviewApi) => {
    const saved = savedScmLayout()
    if (saved) {
      try {
        next.fromJSON(saved)
        return
      } catch (error) {
        console.warn("Could not restore the Source Control layout", error)
      }
    }
    buildDefault(next)
  }, [])

  const teardown = React.useRef<(() => void) | undefined>(undefined)
  React.useEffect(() => () => teardown.current?.(), [])

  const onReady = (next: DockviewApi) => {
    setApi(next)
    if (narrowRef.current) stack(next)
    else restore(next)
    let timer: ReturnType<typeof setTimeout> | undefined
    const stopReset = watchSashReset(next)
    const stopStep = keepInStep(next)
    const layout = next.onDidLayoutChange(() => {
      clearTimeout(timer)
      /* A stacked layout is the narrow panel's, not the reader's: never kept. */
      timer = setTimeout(() => { if (!narrowRef.current) saveScmLayout(next.toJSON()) }, 400)
    })
    return () => {
      clearTimeout(timer)
      stopReset()
      stopStep()
      layout.dispose()
    }
  }

  /* Crossing the narrow line folds the panes together, and back out unfolds
     them to the arrangement the reader had. */
  const wasNarrow = React.useRef(narrow)
  React.useEffect(() => {
    if (!api || wasNarrow.current === narrow) return
    wasNarrow.current = narrow
    if (narrow) stack(api)
    else restore(api)
  }, [narrow, api, restore])

  const theme = React.useMemo(
    () => ({ ...(resolved === "dark" ? themeAbyss : themeLight), tabAnimation: "smooth" as const, dndTabIndicator: "line" as const }),
    [resolved]
  )

  return (
    <PanesContext.Provider value={panes}>
      {/* The thread dock sets `--dock-header-overlap` on its groups, and a custom
          property inherits: zeroed here so these strips do not take its margin.
          `dock-nested` is on this wrapper as well as the grid: an edge group is
          built in a shell *around* the grid element, so a class on the grid alone
          leaves the Locations column wearing the outer dock's tab rules. */}
      <div ref={root} style={{ "--dock-header-overlap": "0px" } as React.CSSProperties} className="dock-nested relative flex min-h-0 flex-1 flex-col">
        {/* The tabs are dockview's, drawn outside this component, so the one close
            door reaches them through context. */}
        <CloseContext.Provider value={closeTab}>
          <DockviewReact
            className="dock-nested thread-dock h-full min-h-0 flex-1"
            components={components}
            defaultRenderer="always"
            defaultTabComponent={ScmTab}
            disableTabsOverflowList
            disableDnd={narrow}
            theme={theme}
            onReady={(event) => {
              teardown.current?.()
              teardown.current = onReady(event.api)
            }}
          />
        </CloseContext.Provider>
      </div>
    </PanesContext.Provider>
  )
}
