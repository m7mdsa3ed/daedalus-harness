/* ── The dock, drawn ──
   `DockSurface` is the dockview instance and its options; `WorkspaceDock` is
   what surrounds it: the component map every kind is registered in, the phone's one-stack rule, the header
   measurement's listeners and the contexts the panels read. What the dock
   *does* is `useWorkspaceDock` (`dock.tsx`); what it says to its panels is
   `dock-context.ts`. */
import * as React from "react"
import {
  DockviewReact,
  themeAbyss,
  themeLight,
  type DockviewApi,
  type IDockviewPanelProps,
} from "dockview-react"
import "dockview-react/dist/styles/dockview.css"

import { ChatPanel } from "@/components/workspace/chat-panel"
import {
  DockContext,
  DockOpenersContext,
  type DockOpeners,
} from "@/components/workspace/dock-context"
import type { DockController } from "@/components/workspace/dock"
import { useRouteDrop } from "@/components/workspace/dock-drop"
import { measureHeaderOverlap, subscribeAppHeader, syncHeaderOverlap } from "@/components/workspace/dock-header"
import { keepInStep } from "@/components/workspace/dock-step"
import { watchPages, watchTabs } from "@/components/workspace/strip-motion"
import { PANEL_PRESS_EVENT } from "@/components/ui/panel"
import { PanelContainer } from "@/components/workspace/panel-container"
import { PanelTab } from "@/components/workspace/panel-tab"
import { PagePanel } from "@/components/workspace/page-panel"
import { WebPanel } from "@/components/workspace/web-panel"
import { UnsupportedPanel } from "@/components/workspace/unsupported-panel"
import { TabActions } from "@/components/workspace/tab-actions"
import { OVERVIEW_DRAG_PX } from "@/lib/workspace/overview-shape"
import {
  dragTabOverview,
  originOf,
  releaseTabOverview,
  type OverviewOrigin,
} from "@/lib/workspace/tab-overview"
import type { Actions } from "@/lib/actions"
import { navigateTo } from "@/lib/router"
import { MOBILE_BREAKPOINT, useIsMobile } from "@/hooks/use-device"
import { useTheme } from "@/lib/theme"
import { useLayoutOptions } from "@/lib/layout-options"
import { PANEL_KINDS } from "@/lib/workspace/panels"

/* The terminal and board carry libraries the rest of the app does not. The
   chat is what the dock opens with, so lazy loading it would only put a
   suspense boundary in front of the first paint. */
const TerminalPanel = React.lazy(async () => ({
  default: (await import("@/components/workspace/terminal-panel"))
    .TerminalPanel as React.FC<IDockviewPanelProps>,
}))
const BrowserPanel = React.lazy(async () => ({
  default: (await import("@/components/workspace/browser-panel"))
    .BrowserPanel as React.FC<IDockviewPanelProps & { actions: Actions }>,
}))
const TasksPanel = React.lazy(async () => ({
  default: (await import("@/components/workspace/tasks-panel"))
    .TasksPanel as React.FC<IDockviewPanelProps & { actions: Actions }>,
}))
/**
 * The dockview surface: the tab, the strip's actions and the options every
 * strip shares. One instance.
 */
export function DockSurface({
  components,
  onReady,
}: {
  components: Record<string, React.FC<IDockviewPanelProps>>
  /** May answer its own teardown. `DockviewReact` drops whatever `onReady`
      returns and never says when it disposes, so the surface keeps it: run on
      the next ready (StrictMode mounts the instance twice) and on unmount. */
  onReady: (api: DockviewApi) => void | (() => void)
}) {
  const { resolved } = useTheme()
  const isMobile = useIsMobile()
  const teardownRef = React.useRef<(() => void) | void>(undefined)
  React.useEffect(
    () => () => {
      teardownRef.current?.()
      teardownRef.current = undefined
    },
    []
  )
  /* ── Reordering a tab is a reorder, not a target picker ──
     Dockview's default is a half-width fill over every tab — a row of slabs
     the size of half a tab, which is what "multiple spots, wrong size" was.
     `smooth` is its own Chrome-style reorder: the dragged tab collapses out of
     the strip, the rest slide apart to open the gap where it would land, and
     they FLIP to their final positions on drop. `line` turns the remaining
     drop overlay into the 1px insertion rule at the tab edge that a strip
     doing its own sliding wants (index.css keeps that variant's border and
     drops the fill). Both are the installed dockview's, not ours — the CSS
     side of it is two declarations there. */
  const theme = React.useMemo(
    () => ({
      ...(resolved === "dark" ? themeAbyss : themeLight),
      tabAnimation: "smooth" as const,
      dndTabIndicator: "line" as const,
    }),
    [resolved]
  )

  return (
    <DockviewReact
      className="session-dock h-full min-h-0 flex-1"
      components={components}
      defaultRenderer="always"
      /* A phone never drags a tab (see the stack rule below). Left on, the
         downward drag that opens the tab grid started dockview's own drag: the
         tab collapsed out of the strip, the pointer was cancelled and the
         strip's header remounted under the opening animation. */
      disableDnd={isMobile}
      defaultTabComponent={PanelTab}
      /* Floating groups are on: a panel over the dock, and — through
         `popoutPanel` — one in a window of its own. `floatingGroupBounds`
         keeps a float from being dragged off-screen, which on a laptop is a
         panel the user cannot get back without clearing the layout. */
      floatingGroupBounds="boundedWithinViewport"
      onReady={(event) => {
        teardownRef.current?.()
        teardownRef.current = onReady(event.api)
      }}
      /* Dockview draws its own overflow chevron once the tabs stop fitting,
         and `TabActions` already draws one at the same end of the same strip
         — two dropdowns side by side, answering the same question. Ours is
         the one that stays: it lists every tab rather than only the hidden
         ones, says what each is doing (`panel-status`) and closes one without
         bringing it back into the strip first. */
      disableTabsOverflowList
      /* No `singleTabMode`: a browser tab is the width of a tab whether it is
         alone or one of nine (`index.css` gives it the same 15rem ceiling and
         lets it shrink), and the strip beside it is the run of emptiness the
         window is dragged by. A lone tab stretched to the whole band used to
         be how that emptiness stayed pressable — it is the void container's
         again now, which is what it is for. */
      rightHeaderActionsComponent={TabActions}
      theme={theme}
    />
  )
}

/* How far a finger travels before the gesture is read at all. The lock is
   that distance: a touch that has moved mostly sideways by then is not this
   gesture and is let go for good. */
const SWIPE_LOCK_PX = 10

/**
 * ── Drag the strip down for the tab overview, on a phone ──
 * The one-stack rule leaves a phone one tab in view and the rest in a list, so
 * a downward drag *on the strip* is the thumb's way to all of them. It is the
 * only gesture the strip still takes: a **sideways** swipe used to walk the
 * tabs a page at a time, dragging the live panel and its neighbour across the
 * screen on every touchmove, and a transcript laid out twice per frame is the
 * cost this removes. Walking the tabs is the chords, the palette rows and the
 * overview's own list, all of which are one render and no drag.
 *
 * Native pointer events on the document (a strip is created and destroyed by
 * dockview, and a nested group has its own), touch only. The strip carries
 * `touch-action: none` below `md` (`index.css`) so the browser hands us the
 * vertical half instead of scrolling the strip.
 */
function useTabSwipe(
  enabled: boolean,
  getApi: () => DockviewApi | undefined
) {
  const apiRef = React.useRef(getApi)
  apiRef.current = getApi
  React.useEffect(() => {
    if (!enabled) return
    let start: {
      id: number
      x: number
      y: number
      locked: boolean
      /* A downward drag drives the tab overview (`tab-overview.tsx`) with
         the finger: the group it opens for and the strip it grows from. */
      grid?: { group: string; origin: OverviewOrigin | null }
      /* The last vertical sample, for the overview's release velocity. */
      py?: number
      pt: number
      v: number
    } | null = null
    let strip: Element | null = null
    const down = (e: PointerEvent) => {
      if (e.pointerType !== "touch" || !e.isPrimary) return
      const target = e.target as Element | null
      /* Only the workspace strip: the thread dock's own strip scrolls sideways. */
      if (!target?.closest(".dv-tabs-and-actions-container") || target.closest(".dock-nested")) return
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, locked: false, pt: e.timeStamp, v: 0 }
      strip = target.closest(".dv-tabs-and-actions-container")
    }
    const move = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return
      const dxs = e.clientX - start.x
      const dx = Math.abs(dxs)
      const dy = Math.abs(e.clientY - start.y)
      if (!start.locked) {
        if (Math.max(dx, dy) < SWIPE_LOCK_PX) return
        /* Sideways is not a gesture here: the strip has none, and a touch
           that went across is let go rather than read as a vertical drag. */
        if (dx > dy) {
          start = null
          return
        }
        start.locked = true
        const group = apiRef.current()?.activeGroup
        /* Only downwards: an upward drag on the strip is nothing. */
        if (group && e.clientY > start.y) start.grid = { group: group.id, origin: originOf(strip) }
        start.py = e.clientY
        start.pt = e.timeStamp
      }
      /* Dragging the tab down grows the overview out of the strip, as on
         Chrome: it follows the finger and is decided on release. */
      if (start.grid) {
        const dt = e.timeStamp - start.pt
        if (dt >= 32) {
          start.v = (e.clientY - (start.py ?? start.y)) / dt
          start.py = e.clientY
          start.pt = e.timeStamp
        }
        const travel = Math.max(0, e.clientY - start.y - SWIPE_LOCK_PX)
        dragTabOverview(start.grid.group, travel / OVERVIEW_DRAG_PX, start.grid.origin)
      }
    }
    const up = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return
      const s = start
      start = null
      if (s.grid) releaseTabOverview(s.v)
    }
    const cancel = () => {
      const s = start
      start = null
      /* The system took the touch: a half-pulled overview goes back. */
      if (s?.grid) releaseTabOverview(-Infinity)
    }
    /* A finger that rested long enough to open the tab's menu is holding the
       menu: pulling the overview out from under it moved two dialogs at once. */
    const pressed = () => {
      if (!start?.locked) start = null
    }
    document.addEventListener(PANEL_PRESS_EVENT, pressed)
    document.addEventListener("pointerdown", down, true)
    document.addEventListener("pointermove", move, true)
    document.addEventListener("pointerup", up, true)
    document.addEventListener("pointercancel", cancel, true)
    return () => {
      document.removeEventListener(PANEL_PRESS_EVENT, pressed)
      document.removeEventListener("pointerdown", down, true)
      document.removeEventListener("pointermove", move, true)
      document.removeEventListener("pointerup", up, true)
      document.removeEventListener("pointercancel", cancel, true)
    }
  }, [enabled])
}

/** Nothing in the frame a panel is opened in, and its page right after. The tab, the
    strip making room and the empty page answer the click; a whole thread or the New
    tab page mounted along with them was one block of work with nothing on screen
    until all of it was done. The second render is one the next click can interrupt. */
function AfterOpen({ children }: { children: React.ReactNode }) {
  const ready = React.useDeferredValue(true, false)
  return ready ? children : null
}

export function WorkspaceDock({
  actions,
  dock,
  onReady,
  onNewTab,
  onOpenPanel,
}: DockOpeners & {
  actions: Actions
  dock: DockController
  onReady: (api: DockviewApi) => void
}) {
  const { hideWorkspaceTabs } = useLayoutOptions()
  /* ── One group on a phone ──
     Two panels side by side in 390px is two panels nobody can read, so below
     `md` the dock is one stack of tabs: every group folds into the active one
     when the window narrows, and any group that appears while it is narrow —
     a restored layout, a tab dragged to an edge, the split chord — folds the
     same way (`onDidAddGroup` below). A width, not a pointer: a tablet in
     landscape can hold a split. Nothing is remembered for the way back; the
     layout the wide window had is whatever the stack is by then. */
  const isMobile = useIsMobile()
  React.useEffect(() => {
    if (isMobile) dock.stackAll()
  }, [isMobile, dock])
  const apiRef = React.useRef<DockviewApi | undefined>(undefined)
  React.useEffect(() => {
    document.documentElement.dataset.workspaceTabs = hideWorkspaceTabs ? "hidden" : "shown"
    if (apiRef.current) syncHeaderOverlap(apiRef.current)
  }, [hideWorkspaceTabs])
  useTabSwipe(isMobile, () => apiRef.current)
  /* Every kind gets an entry, including the ones this build has not written
     yet: Dockview throws on an unknown component name, so a layout saved by a
     newer build would take the whole dock down instead of showing one panel it
     cannot draw.

     Every one of them is wrapped, in this one place, in `PanelContainer` — a
     panel's contents are laid out against the panel, and the wrap is the only
     thing that makes that true (see the file for which half of "mobile" it
     answers and which half stays the window's). */
  const components = React.useMemo(() => {
    const map: Record<string, React.FC<IDockviewPanelProps>> = {}
    /* The Suspense is here for the same reason the container is: three of the
       panels are lazy chunks (see the top of this file), and a boundary per
       panel is a boundary that cannot be forgotten when a fourth is added.
       The fallback is empty on purpose — the panel is already framed by its
       tab and its container, so a spinner inside it is a second thing moving
       in a box that just appeared. */
    const contained =
      (Panel: React.FC<IDockviewPanelProps>): React.FC<IDockviewPanelProps> =>
      (props) => (
        <PanelContainer>
          <AfterOpen>
            <React.Suspense fallback={null}>
              <Panel {...props} />
            </React.Suspense>
          </AfterOpen>
        </PanelContainer>
      )
    for (const kind of PANEL_KINDS) map[kind] = contained(UnsupportedPanel)
    map.chat = contained((props) => (
      <ChatPanel {...(props as IDockviewPanelProps<{ sessionId: string }>)} actions={actions} />
    ))
    map.terminal = contained(TerminalPanel)
    map.tasks = contained((props) => (
      <TasksPanel {...props} actions={actions} />
    ))
    map.web = contained(WebPanel as React.FC<IDockviewPanelProps>)
    map.page = contained(PagePanel as React.FC<IDockviewPanelProps>)
    map.browser = contained((props) => <BrowserPanel {...props} actions={actions} />)
    return map
  }, [actions])

  /* The strip is always shown, because it now says what the panel *is*.

     A single-panel dock used to hide it: the app header said the thread's name
     above it, so the row held nothing but an empty 36px band. In the header's
     own band the tab **is** that name — icon, title and status — so there is no
     count at which hiding it is right.

     A loop rather than a deletion, and it stays wired to the group events:
     dockview serializes a hidden header (`hideHeader` in its `toJSON`), so
     every layout saved by the build that hid it would restore headerless, with
     nothing left in this build to turn it back on. It costs one comparison per
     group and un-stalls those layouts the first time they are read. */
  const handleReady = React.useCallback(
    (api: DockviewApi) => {
      /* Measured after the frame that changed the layout: a group's box is not
         its new one until the browser has laid it out, and a rect read inside
         the event that moved it is the rect it is leaving. Coalesced, because a
         sash drag fires a layout change per pointer frame. */
      let overlapFrame: number | undefined
      const syncOverlap = () => {
        if (overlapFrame !== undefined) cancelAnimationFrame(overlapFrame)
        overlapFrame = requestAnimationFrame(() => {
          overlapFrame = undefined
          syncHeaderOverlap(api)
        })
      }
      const sync = () => {
        for (const group of api.groups) {
          if (group.header.hidden) group.header.hidden = false
        }
        /* After the strip's own visibility, never before: what a panel has to
           pad by depends on whether there is a strip above it. */
        syncOverlap()
      }
      const disposables = [
        api.onDidAddPanel(sync),
        api.onDidRemovePanel(sync),
        /* Closing the last tab lands on the landing console rather than on an
           empty dock. A microtask later, because `fromJSON` empties the dock
           on its way to refilling it — a reload at `/t/x` clears, then adds,
           and a navigation fired between the two would take the URL away from
           the thread being restored. By the microtask the restore is done. */
        api.onDidRemovePanel(() => {
          queueMicrotask(() => {
            if (api.panels.length === 0 && location.pathname !== "/") navigateTo("/")
          })
        }),
        api.onDidAddGroup(sync),
        api.onDidAddGroup(() => {
          if (window.innerWidth < MOBILE_BREAKPOINT && api.groups.length > 1)
            queueMicrotask(dock.stackAll)
        }),
        api.onDidRemoveGroup(sync),
        /* Dragging a tab into another group has to be listened for separately:
           dockview runs a move under a lock that suppresses the panel
           add/remove events, so nothing above fires for it. It is raised once
           the move has settled, which is also the only point at which the
           groups have the boxes the user is looking at — a move that empties a
           column widens every other one, and with it what each owes the
           header's clusters. */
        api.onDidMovePanel(sync),
        /* Every other way a group's box can change (a sash drag, a maximize, the
           sidebar, the window itself) is a size, and `keepInStep` measures in the
           frame of it. */
      ]
      window.addEventListener("resize", syncOverlap)
      /* The header is the other half of the measurement and it moves on its
         own: its left cluster is a 128px skeleton while the app is loading and
         nothing while a thread is routed, and the dock's layout does not change
         when that resolves. Without this the band keeps the reservation it was
         first measured with — on a phone, half the width, which draws the tab
         over against the right edge and never corrects itself. */
      /* What it holds, never how wide it is: that is the dock's own width, and
         `keepInStep` measures the two together. Measured from here, a frame
         late, a new header was held against an old dock. */
      let holds = ""
      const headerResize = new ResizeObserver(() => {
        const header = document.querySelector<HTMLElement>("[data-app-header]")
        const now = [header?.offsetHeight, ...Array.from(header?.querySelectorAll<HTMLElement>("[data-header-left], [data-header-right]") ?? [], (el) => el.offsetWidth)].join()
        if (now === holds) return
        holds = now
        syncOverlap()
      })
      const observeHeader = () => {
        headerResize.disconnect()
        const header = document.querySelector<HTMLElement>("[data-app-header]")
        if (!header) return
        headerResize.observe(header)
        for (const cluster of header.querySelectorAll<HTMLElement>(
          "[data-header-left], [data-header-right]"
        ))
          headerResize.observe(cluster)
      }
      observeHeader()
      /* A shell layout swap mounts a new header under this same dock. */
      const stopHeader = subscribeAppHeader(() => {
        observeHeader()
        syncOverlap()
      })
      queueMicrotask(sync)
      apiRef.current = api
      onReady(api)
      const stopStep = keepInStep(api, () => measureHeaderOverlap(api))
      const stopTabs = watchTabs(api)
      const stopPages = watchPages(api)
      /* Run by `DockSurface` on the next ready and on unmount. */
      return () => {
        if (overlapFrame !== undefined) cancelAnimationFrame(overlapFrame)
        window.removeEventListener("resize", syncOverlap)
        headerResize.disconnect()
        stopStep()
        stopTabs()
        stopPages()
        stopHeader()
        disposables.forEach((disposable) => disposable.dispose())
      }
    },
    [onReady, dock]
  )

  /* Memoised, or every render of the dock hands the strip a new object and
     redraws each group's actions row. */
  const openers = React.useMemo(() => ({ onNewTab, onOpenPanel }), [onNewTab, onOpenPanel])

  /* ── A place dragged in from the sidebar ──
     The rows the dock cannot see (a thread, a project, a settings section) are
     dragged over this box, and where they land is read off the group under the
     pointer (`dock-drop.tsx`). The box is the dock's own frame, so the mark it
     draws is in the coordinates the groups report. */
  const drop = useRouteDrop(dock)

  return (
    <DockContext.Provider value={dock}>
      <DockOpenersContext.Provider value={openers}>
        <div
          ref={drop.ref}
          {...drop.handlers}
          className="relative flex min-h-0 flex-1 flex-col"
        >
          <DockSurface components={components} onReady={handleReady} />
          {drop.indicator}
        </div>
      </DockOpenersContext.Provider>
    </DockContext.Provider>
  )
}
