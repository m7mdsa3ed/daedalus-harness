/* ── The builder dock ──
   The builder is a dock of its own, the way a chat tab is (`workspace/
   thread-dock.tsx`), and drawn like one: a flush surface cut into panes with a
   hairline between them, no floating cards. The canvas is the one panel that cannot close, and the
   step inspector, the assistant, the outline, events, settings, runs, simulate
   and versions are panels beside it that move, split, stack and resize. It replaces
   upstream's single floating sheet, so two of them (the assistant beside a
   step's inspector) can be open at once.

   The panels' content is the builder's state, so the dock does not own it: a
   panel renders `render(id)` read from context, and dockview-react's portals
   keep it inside the builder's React tree. On a phone every panel is a tab
   beside the canvas and nothing drags. */
import * as React from "react"
import { DockviewReact, themeAbyss, themeLight, type DockviewApi, type IDockviewPanelHeaderProps, type IDockviewPanelProps } from "dockview-react"
import { XIcon, type LucideIcon } from "lucide-react"

import "@/components/workspace/card-dock.css"
import { PanelContainer } from "@/components/workspace/panel-container"
import { TabControl } from "@/components/workspace/tab-control"
import { useIsMobile } from "@/hooks/use-device"
import { useTheme } from "@/lib/theme"
import { cn } from "@/lib/utils"

export type DockPanelId = "node" | "assistant" | "outline" | "state" | "events" | "settings" | "runs" | "simulate" | "versions"
export type DockPanelMeta = { title: string; icon: LucideIcon }

export type BuilderDockHandle = {
  open: (id: DockPanelId) => void
  close: (id: DockPanelId) => void
  isOpen: (id: DockPanelId) => boolean
}

type Ctx = {
  canvas: React.ReactNode
  render: (id: DockPanelId) => React.ReactNode
  meta: (id: DockPanelId) => DockPanelMeta
  /** The one close door, so a tab's own ✕ folds the panel back like a header
      button does (lib/morph.ts). */
  close: (id: DockPanelId) => void
}
const DockCtx = React.createContext<Ctx | null>(null)

function syncStrips(api: DockviewApi) {
  for (const group of api.groups) {
    const bare = group.panels.length === 1 && group.panels[0].id === "canvas"
    if (group.header.hidden !== bare) group.header.hidden = bare
    /* The canvas's group is the ground the panels are cut from (only `scm-dock`'s card look reads it). */
    group.element.toggleAttribute("data-ground", group.panels.some((p) => p.id === "canvas"))
  }
}

function CanvasPanel() {
  const ctx = React.useContext(DockCtx)
  /* The canvas is the dock's ground: the panel every other one opens over. */
  return (
    <div data-dock-ground className="relative flex h-full min-h-0 flex-col">
      {ctx?.canvas}
    </div>
  )
}

function ContentPanel({ api }: IDockviewPanelProps) {
  const ctx = React.useContext(DockCtx)
  return (
    <PanelContainer>
      <div className="wf-scope cd-body h-full min-h-0 overflow-y-auto bg-[var(--wf-panel)] text-[var(--wf-ink)]">{ctx?.render(api.id as DockPanelId)}</div>
    </PanelContainer>
  )
}

function useActive(api: IDockviewPanelHeaderProps["api"]) {
  const sub = React.useCallback((fn: () => void) => {
    const d = api.onDidActiveChange(fn)
    return () => d.dispose()
  }, [api])
  return React.useSyncExternalStore(sub, () => api.isActive, () => api.isActive)
}

function Tab({ api }: IDockviewPanelHeaderProps) {
  const ctx = React.useContext(DockCtx)
  const active = useActive(api)
  const meta = api.id === "canvas" ? null : ctx?.meta(api.id as DockPanelId)
  const Icon = meta?.icon
  const title = meta?.title ?? "Canvas"
  return (
    <div
      data-active={active || undefined}
      className={cn(
        "dock-tab relative flex h-full min-w-0 max-w-56 items-center gap-2 px-3 text-xs leading-4 font-medium",
        active ? "text-foreground" : "text-muted-foreground hover:text-foreground"
      )}
    >
      {Icon ? (
        <span data-tab-mark aria-hidden className="flex shrink-0 items-center">
          <Icon className="size-3.5" />
        </span>
      ) : null}
      <span data-tab-title className="flex min-w-0 flex-1 flex-col justify-center">
        <span className="min-w-0 truncate">{title}</span>
      </span>
      {api.id !== "canvas" ? (
        <span data-tab-controls className="absolute inset-y-0 right-(--frame-p) flex items-center">
          <TabControl data-tab-action="close" label={`Close ${title}`} icon={XIcon} onClick={() => ctx?.close(api.id as DockPanelId)} />
        </span>
      ) : null}
    </div>
  )
}

const components = { canvas: CanvasPanel, content: ContentPanel }

export function BuilderDock({
  canvas,
  render,
  meta,
  initial,
  handleRef,
  onOpenChange,
}: {
  canvas: React.ReactNode
  render: (id: DockPanelId) => React.ReactNode
  meta: (id: DockPanelId) => DockPanelMeta
  /** Panels open on first mount (a `?run=` link opens Runs). */
  initial?: DockPanelId[]
  handleRef: React.Ref<BuilderDockHandle>
  /** Which panels are open, after every add or close. */
  onOpenChange: (open: Set<DockPanelId>) => void
}) {
  const { resolved } = useTheme()
  const stacked = useIsMobile()
  const apiRef = React.useRef<DockviewApi | null>(null)
  const stackedRef = React.useRef(stacked)
  stackedRef.current = stacked
  const metaRef = React.useRef(meta)
  metaRef.current = meta
  const onOpenRef = React.useRef(onOpenChange)
  onOpenRef.current = onOpenChange

  const open = React.useCallback((id: DockPanelId) => {
    const api = apiRef.current
    if (!api) return
    if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
    const existing = api.getPanel(id)
    if (existing) {
      existing.api.setActive()
      return
    }
    const title = metaRef.current(id).title
    if (stackedRef.current) {
      api.addPanel({ id, component: "content", title, renderer: "onlyWhenVisible", position: { referencePanel: "canvas" } })
      return
    }
    /* A new panel is a tab in a card that is already open (the one in front
       first): splitting the canvas again for every panel left a row of slivers.
       Only the first panel makes a card, a column on the right. */
    const card = api.activeGroup?.panels.some((p) => p.id !== "canvas") ? api.activeGroup : api.groups.find((g) => g.panels.some((p) => p.id !== "canvas"))
    api.addPanel({
      id,
      component: "content",
      title,
      /* Inside the group's own container, not an overlay laid over it: an
         overlay is positioned on the container's rect and painted over it. */
      renderer: "onlyWhenVisible",
      position: card ? { referenceGroup: card.id } : { referencePanel: "canvas", direction: "right" },
      ...(card ? {} : { initialWidth: Math.max(380, Math.min(480, Math.round(api.width * 0.34))) }),
    })
  }, [])

  /* One close door for every panel, whichever ✕ it came from: the header's
     button, the strip tab's own. */
  const close = React.useCallback((id: DockPanelId) => {
    apiRef.current?.getPanel(id)?.api.close()
  }, [])

  React.useImperativeHandle(
    handleRef,
    () => ({
      open,
      close,
      isOpen: (id) => Boolean(apiRef.current?.getPanel(id)),
    }),
    [open, close],
  )

  const teardown = React.useRef<(() => void) | undefined>(undefined)
  React.useEffect(() => () => teardown.current?.(), [])

  const theme = React.useMemo(
    () => ({ ...(resolved === "dark" ? themeAbyss : themeLight), tabAnimation: "smooth" as const, dndTabIndicator: "line" as const }),
    [resolved],
  )

  const ctx = React.useMemo<Ctx>(() => ({ canvas, render, meta, close }), [canvas, render, meta, close])

  return (
    <DockCtx.Provider value={ctx}>
      <div className="relative flex h-full min-h-0 flex-1 flex-col">
      <DockviewReact
        className="dock-nested pane-dock h-full min-h-0 flex-1"
        components={components}
        defaultTabComponent={Tab}
        disableTabsOverflowList
        disableDnd={stacked}
        theme={theme}
        onReady={({ api }) => {
          teardown.current?.()
          apiRef.current = api
          api.addPanel({ id: "canvas", component: "canvas", title: "Canvas", renderer: "always" })
          const report = () => {
            syncStrips(api)
            onOpenRef.current(new Set(api.panels.map((p) => p.id).filter((id) => id !== "canvas") as DockPanelId[]))
          }
          const subs = [api.onDidAddPanel(report), api.onDidRemovePanel(report), api.onDidMovePanel(report), api.onDidAddGroup(report)]
          for (const id of initial ?? []) open(id)
          api.getPanel("canvas")?.api.setActive()
          report()
          teardown.current = () => {
            subs.forEach((s) => s.dispose())
            if (apiRef.current === api) apiRef.current = null
          }
        }}
      />
      </div>
    </DockCtx.Provider>
  )
}
