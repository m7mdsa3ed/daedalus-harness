/* ── The thread dock ──
   A chat tab on a wide screen is a dock of its own: the transcript and every
   panel that is about *this* thread — Changes, Agents, Details, its
   shell, its preview — moved, split and resized inside the tab.
   **On a phone it is the same dock, stacked**: no room for a split, so every
   panel is a tab beside the transcript's own, and nothing drags.
   It opens as the transcript alone, with no strip: the thread is not a tab.
   The + over it opens the rest, each at its kind's own place (`SLOT`), and
   the panes are drawn flush — one surface cut by hairlines, not the outer
   dock's floating cards (`.dock-nested` in index.css).

   **A closed world** (`lib/workspace/thread-docks.ts`): nothing crosses into
   the outer dock or out of it. That is what separates this from the group
   panel that was removed (`docs/client.md`): the outer dock never has to look
   inside one, so there is no `attachNested`, no second place a panel can be,
   and no outer tab menu asked about an inner tab — the inner tab is its own.

   The panels that were outer kinds — terminal and preview — are the same
   components, unchanged: this dock hands them a `DockContext` of its own, so a
   terminal's restart, its close guard and a preview's helper run all land in
   here instead of the outer dock. */
import { MENU_WIDTH } from "@/components/menu-row"
import "@/components/workspace/card-dock.css"
import { watchSashReset } from "@/components/workspace/dock-sizes"
import * as React from "react"
import {
  DockviewReact,
  themeAbyss,
  themeLight,
  type DockviewApi,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
} from "dockview-react"
import {
  AppWindowIcon,
  BotIcon,
  FolderTreeIcon,
  GitCompareIcon,
  GlobeIcon,
  ActivityIcon,
  InfoIcon,
  Maximize2Icon,
  Minimize2Icon,
  PlusIcon,
  SquareTerminalIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import { AgentIcon } from "@/components/entity-icon"
import { useIsMobile } from "@/hooks/use-device"
import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelItem, PanelSeparator, PanelTrigger } from "@/components/ui/panel"
import { ThreadSection, type ThreadSectionKind } from "@/components/thread-view/thread-inspector"
import { ThreadView } from "@/components/thread-view/thread-view"
import {
  DockContext,
  useDock,
  type CloseGuard,
  type WorkspaceDock,
} from "@/components/workspace/dock-context"
import { PanelContainer } from "@/components/workspace/panel-container"
import { PanelLanding, panelFlight, panelKey } from "@/components/workspace/panel-morph"
import { subscribeDockLayout } from "@/lib/workspace/panel-overlap"
import type { Actions } from "@/lib/actions"
import { reportError } from "@/lib/errors"
import { InspectorContext, ThreadJumpContext, readingMark, type InspectorTab } from "@/lib/inspector"
import { morphOut, pending, takeoff } from "@/lib/morph"
import { useAllProjects } from "@/lib/queries/catalog"
import { useFeature } from "@/lib/queries/surfaces"
import { useBrowserAvailable } from "@/lib/queries/browser"
import { useLayoutOptions } from "@/lib/layout-options"
import { useSessionMeta, useStoreSelect, useThread } from "@/lib/store"
import { useTheme } from "@/lib/theme"
import { uuid } from "@/lib/uuid"
import { HOME_PROJECT_ID, panelId, type PanelDescriptor } from "@/lib/workspace/panels"
import { createTerminal } from "@/lib/workspace/terminals"
import {
  registerThreadDock,
  saveThreadLayout,
  threadLayout,
  ThreadDockContext,
  useThreadDockHandle,
  useThreadDockSession,
  type ThreadDockHandle,
  type ThreadPanelKind,
} from "@/lib/workspace/thread-docks"

const TerminalPanel = React.lazy(async () => ({
  default: (await import("@/components/workspace/terminal-panel")).TerminalPanel as React.FC<IDockviewPanelProps>,
}))
const WebPanel = React.lazy(async () => ({
  default: (await import("@/components/workspace/web-panel")).WebPanel as React.FC<IDockviewPanelProps>,
}))
const BrowserPanel = React.lazy(async () => ({
  default: (await import("@/components/workspace/browser-panel")).BrowserPanel as React.FC<
    IDockviewPanelProps & { actions: Actions }
  >,
}))

const KINDS: Record<ThreadPanelKind, { title: string; icon: LucideIcon | null }> = {
  transcript: { title: "Thread", icon: null },
  changes: { title: "Source Control", icon: GitCompareIcon },
  agents: { title: "Agents", icon: BotIcon },
  details: { title: "Details", icon: InfoIcon },
  trace: { title: "Trace", icon: ActivityIcon },
  terminal: { title: "Terminal", icon: SquareTerminalIcon },
  web: { title: "Preview", icon: AppWindowIcon },
  browser: { title: "Browser", icon: GlobeIcon },
}

/** The readings — one panel each, the id is the kind. */
const SECTIONS: ThreadSectionKind[] = ["changes", "agents", "details", "trace"]

/* ── Where each kind lives ──
   A panel opens at its kind's own place, not wherever the focus happens to be:
   the readings are one column down the right edge, the preview stands beside the transcript, a shell sits under it. Once a slot has a group,
   its kinds join that group as tabs; move one and the slot follows it. A side or
   beside kind whose slot has no group yet joins a group already open beside
   the transcript rather than splitting the thread again; a shell never does. */
type Slot = "side" | "beside" | "below"
const SLOT: Record<Exclude<ThreadPanelKind, "transcript">, Slot> = {
  changes: "side",
  agents: "side",
  details: "side",
  trace: "side",
  web: "beside",
  browser: "beside",
  terminal: "below",
}

/** Put a panel in, or show the one there is. Stacked (a phone), every panel is
    a tab in the transcript's group. */
function place(
  api: DockviewApi,
  id: string,
  kind: Exclude<ThreadPanelKind, "transcript">,
  params?: object,
  stacked = false
) {
  /* A maximized group hides the rest, and so would the panel being opened. */
  if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
  const existing = api.getPanel(id)
  if (existing) {
    if (params) existing.api.updateParameters(params as Record<string, unknown>)
    existing.api.setActive()
    return
  }
  if (stacked) {
    api.addPanel({
      id,
      component: kind,
      title: KINDS[kind].title,
      params: params as Record<string, unknown> | undefined,
      position: { referencePanel: "transcript" },
    })
    return
  }
  const slot = SLOT[kind]
  /* Its slot's group first. Failing that, a side or beside kind joins a pane
     already open beside the transcript (the focused one, else any) as a tab;
     a shell keeps its own pane under the transcript and shares with neither. */
  const transcriptGroup = api.getPanel("transcript")?.group
  const slotOf = (panel: IDockviewPanel) => SLOT[panel.api.component as keyof typeof SLOT]
  const besides = api.panels.filter((panel) => panel.group !== transcriptGroup)
  const shared = slot === "below" ? [] : besides.filter((panel) => slotOf(panel) !== "below")
  const home =
    besides.find((panel) => slotOf(panel) === slot) ??
    shared.find((panel) => panel.group === api.activeGroup) ??
    shared[0]
  const position = home
    ? { referenceGroup: home.group.id }
    : slot === "side"
      ? { direction: "right" as const }
      : { referencePanel: "transcript", direction: slot === "below" ? ("below" as const) : ("right" as const) }
  api.addPanel({
    id,
    component: kind,
    title: KINDS[kind].title,
    params: params as Record<string, unknown> | undefined,
    position,
    ...(home
      ? {}
      : slot === "below"
        ? { initialHeight: 260 }
        : /* Source Control is a dock of its own and wants room: most of the
             thread's width, the transcript keeping the rest. */
          { initialWidth: kind === "changes" ? Math.max(340, Math.round(api.width * 0.7)) : slot === "side" ? 340 : 520 }),
  })
  /* Joined to a column that was already there, it would keep that column's width. */
  if (kind === "changes") api.getPanel(id)?.group.api.setSize({ width: Math.max(340, Math.round(api.width * 0.7)) })
}

/** Fold every group into the transcript's — a layout split on a wide screen,
    read on a narrow one. */
function stack(api: DockviewApi) {
  const home = api.getPanel("transcript")?.group
  if (!home) return
  for (const panel of api.panels) if (panel.group !== home) panel.api.moveTo({ group: home })
  syncStrips(api)
}

/** The transcript's group wears no strip — it is the thread, not a tab — until
    something is dragged in beside it, when there are tabs to tell apart. */
function syncStrips(api: DockviewApi) {
  for (const group of api.groups) {
    const bare = group.panels.length === 1 && group.panels[0].id === "transcript"
    if (group.header.hidden !== bare) group.header.hidden = bare
    /* The transcript's group is the ground; every other group is a card (card-dock.css). */
    group.element.toggleAttribute("data-ground", group.panels.some((p) => p.id === "transcript"))
  }
}

/** A strip that is shown at the top of this dock is under the app header when
    the outer group is a banded overlay (flush layout): the nested dock has no
    padding of its own, so each group clears whatever the header covers of *it*
    (`.dock-nested` reads `--dock-header-overlap` for the strip's margin). */
function clearHeader(api: DockviewApi) {
  const header = document.querySelector<HTMLElement>("[data-app-header]")
  const bottom = header?.getBoundingClientRect().bottom ?? 0
  for (const group of api.groups) {
    const top = group.element.getBoundingClientRect().top
    const covered = group.header.hidden ? 0 : Math.max(0, Math.round(bottom - top))
    group.element.style.setProperty("--dock-header-overlap", `${covered}px`)
  }
}

export { useThreadDockHandle, useThreadDockSession }

export function ThreadDock({ sessionId, actions }: { sessionId: string; actions: Actions }) {
  const outer = useDock()
  const meta = useSessionMeta(sessionId)
  const projects = useAllProjects()
  const { resolved } = useTheme()
  const stacked = useIsMobile()
  const stackedRef = React.useRef(stacked)
  stackedRef.current = stacked
  const apiRef = React.useRef<DockviewApi | null>(null)
  /* The dock's own box: where a reading's flight to its panel is matched and
     drawn (lib/morph.ts), since the panel is a pane beside the transcript the
     reading sits in. */
  const rootRef = React.useRef<HTMLDivElement>(null)
  const guardsRef = React.useRef(new Map<string, CloseGuard>())
  const jumpRef = React.useRef<((id?: string, turn?: { turnId: string; seq: number }) => void) | null>(null)

  /* Read through refs by the handle, which has to stay one object: it is
     registered once and captured by every panel's context. */
  const metaRef = React.useRef(meta)
  metaRef.current = meta
  const projectsRef = React.useRef(projects)
  projectsRef.current = projects

  const handle = React.useMemo<ThreadDockHandle>(() => {
    const add = (id: string, kind: Exclude<ThreadPanelKind, "transcript">, params?: object) => {
      const api = apiRef.current
      if (!api) return
      /* A panel that is not there yet grows out of whatever asked for it
         (lib/morph.ts): the reading that was pressed, if one already took off,
         else the + every panel is opened from — which is also the honest origin
         for one nobody pressed for (the agent's first browser call). */
      if (!api.getPanel(id) && !pending(panelFlight(id))) takeoff(panelFlight(id), panelKey(rootRef.current))
      place(api, id, kind, params, stackedRef.current)
    }
    return {
      jump(id, turn) {
        apiRef.current?.getPanel("transcript")?.api.setActive()
        jumpRef.current?.(id, turn)
      },
      open(kind, reuse, options) {
        const api = apiRef.current
        const current = metaRef.current
        if (!api || !current) return
        const projectId = current.projectId ?? HOME_PROJECT_ID
        if (kind === "terminal") {
          const shell = api.panels.find((panel) => panel.api.component === "terminal")
          if (shell && reuse) return shell.api.setActive()
          const cwd = current.worktree?.path
          createTerminal(projectId, { cwd, sessionId: current.id }).then(
            (created) => {
              const panel: PanelDescriptor = {
                kind: "terminal",
                projectId,
                terminalId: created.id,
                sessionId: current.id,
                ...(cwd ? { cwd } : {}),
              }
              add(panelId(panel), "terminal", panel)
            },
            (err) => reportError(err, "Couldn't open a terminal")
          )
          return
        }
        if (kind === "transcript") return api.getPanel("transcript")?.api.setActive()
        if (kind === "web") {
          /* The thread's own files. One Preview per project in this dock, under
             the id a mention or a source-control row already opens — so `Files`
             shows that one rather than a second, empty explorer beside it, and
             a file already being read stays on screen: asking for the panel is
             not asking for it to forget where it was pointed. */
          const panel: PanelDescriptor = { kind: "web", viewId: "default", projectId }
          const open = api.getPanel(panelId(panel))
          if (open) return open.api.setActive()
          add(panelId(panel), "web", panel)
          return
        }
        if (kind === "browser") {
          /* The project's browser is one per project and shared, so a thread
             holds one view of it: asking again shows that view. A fresh one
             (`reuse` false) is a second window onto the same browser. */
          const open = api.panels.find((panel) => panel.api.component === "browser")
          const tabId = options?.browserTab
          if (open && reuse) {
            /* Pointing a view at a tab is a parameter, like any reload's: the
               panel `watch`es whatever its descriptor names. */
            if (tabId) open.api.updateParameters({ ...(open.params ?? {}), tabId })
            return open.api.setActive()
          }
          const panel: PanelDescriptor = {
            kind: "browser",
            projectId,
            viewId: open ? uuid().slice(0, 8) : "default",
            ...(tabId ? { tabId } : {}),
          }
          add(panelId(panel), "browser", panel)
          return
        }
        add(kind, kind)
      },
    }
  }, [])

  /* The `DockContext` every panel in here reads: the outer dock, with the
     doors a panel uses on *itself* pointed at this instance. Anything not in
     here (a chat, a page) still goes to the outer dock. */
  const inner = React.useMemo<WorkspaceDock>(() => {
    const own = (id: string) => apiRef.current?.getPanel(id)
    return {
      ...outer,
      openPanel: (panel, options) => {
        if (panel.kind === "terminal" || panel.kind === "web" || panel.kind === "browser") {
          if (apiRef.current) place(apiRef.current, panelId(panel), panel.kind, panel, stackedRef.current)
          return
        }
        outer.openPanel(panel, options)
      },
      closePanel: async (id) => {
        const panel = own(id)
        if (!panel) return outer.closePanel(id)
        if (id === "transcript") return
        const guard = guardsRef.current.get(id)
        if (guard && !(await guard())) return
        /* A panel folds back into where it came from: a reading's into its
           reading, every other into the + (and a reading's too, where the
           composer is not drawing it). Kept here, before the dock takes the
           pane away: by the time React unmounts what was in it, there is no box
           left to measure. */
        const root = rootRef.current
        if (root) {
          const section = SECTIONS.find((kind) => kind === id)
          const box = [...root.querySelectorAll<HTMLElement>("[data-panel-box]")].find(
            (el) => el.dataset.panelBox === id
          )
          morphOut(box, () => (section ? readingMark(root, section) : null) ?? panelKey(root), true)
        }
        apiRef.current?.removePanel(panel)
      },
      registerCloseGuard: (id, guard) => {
        guardsRef.current.set(id, guard)
        return () => {
          if (guardsRef.current.get(id) === guard) guardsRef.current.delete(id)
        }
      },
      isPanelOpen: (id) => !!own(id) || outer.isPanelOpen(id),
    }
  }, [outer])

  React.useEffect(() => registerThreadDock(sessionId, handle), [sessionId, handle])
  useBrowserAutoOpen(sessionId, handle)
  /* A window narrowed past the phone's width folds its splits the same way. */
  React.useEffect(() => {
    if (stacked && apiRef.current) stack(apiRef.current)
  }, [stacked])

  const onReady = React.useCallback(
    (api: DockviewApi) => {
      apiRef.current = api
      const layout = threadLayout(sessionId)
      if (layout) {
        try {
          api.fromJSON(layout)
        } catch (error) {
          console.warn("Could not restore the thread's layout", error)
          api.clear()
        }
      }
      /* The transcript is always there; everything else comes from the +. */
      if (!api.getPanel("transcript")) {
        const first = api.panels[0]
        api.addPanel({
          id: "transcript",
          component: "transcript",
          title: KINDS.transcript.title,
          ...(first ? { position: { referencePanel: first.id, direction: "left" as const } } : {}),
        })
      }
      if (stackedRef.current) stack(api)
      api.getPanel("transcript")?.api.setActive()
      syncStrips(api)

      /* A divider resets on a double-click. A new pane is *not* evened out here:
         each kind opens at the width it was given (`place`), a readings column
         narrower than a preview. */
      const stopReset = watchSashReset(api)
      let timer: ReturnType<typeof setTimeout> | undefined
      /* Measured a frame late: a rect read inside the event that moved a group
         is the one it is leaving. */
      let frame: number | undefined
      const clear = () => {
        if (frame !== undefined) cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => {
          frame = undefined
          clearHeader(api)
        })
      }
      const strips = () => {
        syncStrips(api)
        clear()
      }
      strips()
      const disposables = [
        api.onDidLayoutChange(() => {
          clearTimeout(timer)
          timer = setTimeout(() => saveThreadLayout(sessionId, api.toJSON()), 400)
        }),
        api.onDidAddPanel(strips),
        api.onDidRemovePanel(strips),
        /* A drag runs under dockview's lock and raises neither of the two above. */
        api.onDidMovePanel(strips),
        api.onDidAddGroup(strips),
        api.onDidLayoutChange(clear),
        { dispose: subscribeDockLayout(clear) },
      ]
      return () => {
        clearTimeout(timer)
        if (frame !== undefined) cancelAnimationFrame(frame)
        saveThreadLayout(sessionId, api.toJSON())
        stopReset()
        disposables.forEach((disposable) => disposable.dispose())
        if (apiRef.current === api) apiRef.current = null
      }
    },
    [sessionId]
  )

  const components = React.useMemo(() => {
    const contained =
      (Panel: React.FC<IDockviewPanelProps>): React.FC<IDockviewPanelProps> =>
      (props) => (
        <PanelContainer>
          <PanelLanding id={props.api.id} ground={props.api.id === "transcript"}>
            <React.Suspense fallback={null}>
              <Panel {...props} />
            </React.Suspense>
          </PanelLanding>
        </PanelContainer>
      )
    const map: Record<string, React.FC<IDockviewPanelProps>> = {
      transcript: contained(() => (
        <div data-dock-ground className="relative flex h-full min-h-0 flex-col">
          <ThreadView sessionId={sessionId} actions={actions} docked />
          <ThreadPanelsMenu />
        </div>
      )),
      terminal: contained(TerminalPanel),
      web: contained(WebPanel),
      browser: contained((props) => <BrowserPanel {...props} actions={actions} />),
    }
    for (const section of SECTIONS)
      map[section] = contained(() => <SectionPanel section={section} sessionId={sessionId} />)
    return map
  }, [sessionId, actions])

  const theme = React.useMemo(
    () => ({
      ...(resolved === "dark" ? themeAbyss : themeLight),
      tabAnimation: "smooth" as const,
      dndTabIndicator: "line" as const,
    }),
    [resolved]
  )

  /* "Open in inspector" from the composer's readings: the reading's panel. */
  const openReading = React.useCallback(
    (tab: InspectorTab) => {
      /* Taken off before the dock moves anything: stacked (a phone), opening
         the panel hides the transcript the reading is in. */
      takeoff(panelFlight(tab), readingMark(rootRef.current, tab))
      handle.open(tab)
    },
    [handle]
  )
  const value = React.useMemo(() => ({ sessionId, handle }), [sessionId, handle])

  /* `DockviewReact` drops whatever `onReady` returns, so the teardown is kept
     here and run on the next ready (StrictMode mounts twice) and on unmount. */
  const teardownRef = React.useRef<(() => void) | undefined>(undefined)
  React.useEffect(() => () => teardownRef.current?.(), [])

  return (
    <DockContext.Provider value={inner}>
      <ThreadDockContext.Provider value={value}>
        <InspectorContext.Provider value={meta ? openReading : null}>
          <ThreadJumpContext.Provider value={jumpRef}>
            {/* `isolate`: a ghost flies over the dock's own panes, and must not
                climb past this box onto the app's header with it. */}
            <div ref={rootRef} data-morph-scope="" className="relative isolate flex h-full min-h-0 flex-1 flex-col">
            <DockviewReact
              className="dock-nested card-dock h-full min-h-0 flex-1"
              components={components}
              defaultRenderer="always"
              defaultTabComponent={ThreadTab}
              disableTabsOverflowList
              disableDnd={stacked}
              theme={theme}
              onReady={(event) => {
                teardownRef.current?.()
                teardownRef.current = onReady(event.api)
              }}
            />
            <div data-morph-layer="" aria-hidden className="morph-layer" />
            </div>
          </ThreadJumpContext.Provider>
        </InspectorContext.Provider>
      </ThreadDockContext.Provider>
    </DockContext.Provider>
  )
}

/* ── Auto-open on an agent's first browser call ──
   `browser_activity` is said once per thread per server boot, the first time
   the agent's call leaves it on a tab. Once per *mount* too: a thread whose
   panel the reader closed is not reopened by the same event folding again,
   and a later one (after a server restart) is a new first time. Device-local
   off switch: how a thread is laid out is the reader's. */
function useBrowserAutoOpen(sessionId: string, handle: ThreadDockHandle) {
  const enabled = useFeature("browserMcp")
  const { browserAutoOpen } = useLayoutOptions()
  const activity = useStoreSelect((state) => state.threads[sessionId]?.browserTab ?? null)
  const seen = React.useRef<number | null>(null)
  React.useEffect(() => {
    if (!activity || seen.current === activity.at) return
    seen.current = activity.at
    if (!enabled || !browserAutoOpen) return
    handle.open("browser", true, { browserTab: activity.tabId })
  }, [activity, enabled, browserAutoOpen, handle])
}

function SectionPanel({
  section,
  sessionId,
}: {
  section: ThreadSectionKind
  sessionId: string
}) {
  const meta = useSessionMeta(sessionId)
  const thread = useThread(sessionId)
  const jump = React.useContext(ThreadJumpContext)
  const dock = React.useContext(ThreadDockContext)
  if (!meta) return null
  return (
    <div
      data-reading-panel={section}
      className="flex h-full min-h-0 flex-col pt-[var(--dock-content-overlap,0px)]"
    >
      <ThreadSection
        section={section}
        thread={thread}
        meta={meta}
        onJump={(id) => {
          dock?.handle.open("transcript", true)
          jump?.current?.(id)
        }}
      />
    </div>
  )
}

/** A value dockview pushes — a read at render time would never change again. */
function useApiValue<T>(subscribe: (onChange: () => void) => { dispose: () => void }, read: () => T): T {
  const sub = React.useCallback(
    (onChange: () => void) => {
      const disposable = subscribe(onChange)
      return () => disposable.dispose()
    },
    [subscribe]
  )
  return React.useSyncExternalStore(sub, read, read)
}

/** The inner tab: the outer tab's material (`.dock-tab`), without its menu —
    every row of that menu is about the outer dock. Nothing inside it is
    focusable, for the reason `panel-tab.tsx` gives. */
function ThreadTab({ api, containerApi }: IDockviewPanelHeaderProps) {
  const dock = useDock()
  const ctx = React.useContext(ThreadDockContext)
  const meta = useSessionMeta(ctx?.sessionId ?? "")
  const onActive = React.useCallback((fn: () => void) => api.onDidActiveChange(fn), [api])
  const onTitle = React.useCallback((fn: () => void) => api.onDidTitleChange(fn), [api])
  const active = useApiValue(onActive, () => api.isActive)
  const title = useApiValue(onTitle, () => api.title ?? "")
  const kind = api.component as ThreadPanelKind
  const Icon = KINDS[kind]?.icon
  const closable = api.id !== "transcript"
  const onLayout = React.useCallback(
    (fn: () => void) => {
      const subs = [containerApi.onDidMaximizedGroupChange(fn), containerApi.onDidLayoutChange(fn)]
      return { dispose: () => subs.forEach((sub) => sub.dispose()) }
    },
    [containerApi]
  )
  /* Only worth offering where there is another group to fill over. */
  const canFill = useApiValue(onLayout, () => containerApi.hasMaximizedGroup() || containerApi.groups.length > 1)
  const filled = useApiValue(onLayout, () => !!containerApi.getPanel(api.id)?.api.isMaximized())
  return (
    <div className="flex h-full min-w-0 items-center">
      <div
        data-active={active || undefined}
        className="cd-tab"
        onKeyDown={(event) => {
          if (closable && (event.key === "Delete" || event.key === "Backspace")) void dock.closePanel(api.id)
        }}
      >
        <span data-tab-mark aria-hidden className="cd-tab-mark">
          {Icon ? <Icon className="size-3" /> : <AgentIcon agentId={meta?.agentId} className="size-3" />}
        </span>
        <span data-tab-title className="truncate">{title}</span>
        {canFill && (
          <button
            type="button"
            tabIndex={-1}
            data-tab-action="maximize"
            aria-label={filled ? "Restore the columns" : "Fill the thread"}
            title={filled ? "Restore the columns" : "Fill the thread"}
            className="cd-tab-action"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              const panel = containerApi.getPanel(api.id)
              if (containerApi.hasMaximizedGroup()) containerApi.exitMaximizedGroup()
              else if (panel) containerApi.maximizeGroup(panel)
            }}
          >
            {filled ? <Minimize2Icon className="size-3" /> : <Maximize2Icon className="size-3" />}
          </button>
        )}
        {closable && (
          <button
            type="button"
            tabIndex={-1}
            data-tab-action="close"
            aria-label={`Close ${title}`}
            title={`Close ${title}`}
            className="cd-tab-close"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              void dock.closePanel(api.id)
            }}
          >
            <XIcon className="size-3" />
          </button>
        )}
      </div>
    </div>
  )
}

/** The + over the transcript — the one door to the thread's panels, since the
    transcript wears no strip. A reading already open is shown,
    not doubled; a terminal is a new shell. */
function ThreadPanelsMenu() {
  const ctx = React.useContext(ThreadDockContext)
  /* The Trace reading needs a server that records model calls. */
  const modelCalls = useFeature("modelCalls")
  const browser = useBrowserAvailable()
  if (!ctx) return null
  const row = (kind: ThreadPanelKind, label = KINDS[kind].title) => {
    const Icon = KINDS[kind].icon
    return (
      <PanelItem key={kind} onClick={() => ctx.handle.open(kind, kind !== "terminal")}>
        {Icon && <Icon />}
        {label}
      </PanelItem>
    )
  }
  return (
    <div className="absolute right-3 top-[var(--dock-content-overlap,0px)] z-30 mt-2">
      <Panel>
        <PanelTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost"
              data-panel-key=""
              aria-label="Open a panel in this thread"
              title="Open a panel in this thread"
              className="text-muted-foreground"
            >
              <PlusIcon />
            </Button>
          }
        />
        <PanelContent align="end" className={MENU_WIDTH}>
          {SECTIONS.filter((kind) => kind !== "trace" || modelCalls).map((kind) => row(kind))}
          <PanelSeparator />
          {/* The thread's own files, beside the transcript. Labelled "Files"
              because with nothing open that is exactly what it is; the tab takes
              the name of the file once one is opened, and keeps the Preview's
              own mark (`KINDS.web`) because it is that one panel. */}
          <PanelItem onClick={() => ctx.handle.open("web", true)}>
            <FolderTreeIcon /> Files
          </PanelItem>
          {browser && row("browser")}
          {row("terminal", "New terminal")}
        </PanelContent>
      </Panel>
    </div>
  )
}
