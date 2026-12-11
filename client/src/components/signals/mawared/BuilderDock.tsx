/* ── The builder dock ──
   The builder is a dock of its own, the way a chat tab is (`workspace/
   thread-dock.tsx`): the canvas is the one panel that cannot close, and the
   step inspector, the assistant, events, settings, runs, simulate and versions
   are panels beside it that move, split, stack and resize. It replaces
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
import { PanelLanding, panelFlight, panelKey } from "@/components/workspace/panel-morph"
import { morphOut, pending, takeoff } from "@/lib/morph"
import { useIsMobile } from "@/hooks/use-device"
import { useTheme } from "@/lib/theme"

export type DockPanelId = "node" | "assistant" | "events" | "settings" | "runs" | "simulate" | "versions"
export type DockPanelMeta = { title: string; icon: LucideIcon }

export type BuilderDockHandle = {
  /** Open a panel. `from` is what asked for it — a header button, a step on the
      canvas — so the card grows out of it (lib/morph.ts). Absent, it grows from
      the canvas key. */
  open: (id: DockPanelId, from?: Element | null) => void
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
    /* The canvas's group is the ground; every other group is a card (card-dock.css). */
    group.element.toggleAttribute("data-ground", group.panels.some((p) => p.id === "canvas"))
  }
}

function CanvasPanel() {
  const ctx = React.useContext(DockCtx)
  /* The canvas is the dock's ground: every other panel opens out of what asked
     for it and folds back into it, and the canvas itself is never an arrival
     (PanelLanding, ground). */
  return (
    <PanelLanding id="canvas" ground>
      <div data-dock-ground className="relative flex h-full min-h-0 flex-col">
        {ctx?.canvas}
      </div>
    </PanelLanding>
  )
}

function ContentPanel({ api }: IDockviewPanelProps) {
  const ctx = React.useContext(DockCtx)
  return (
    <PanelContainer>
      <PanelLanding id={api.id}>
        <div className="wf-scope cd-body h-full min-h-0 overflow-y-auto bg-[var(--wf-panel)] text-[var(--wf-ink)]">{ctx?.render(api.id as DockPanelId)}</div>
      </PanelLanding>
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
  return (
    <div className="flex h-full min-w-0 items-center">
      <div data-active={active || undefined} className="cd-tab">
        {Icon ? (
          <span aria-hidden className="cd-tab-mark">
            <Icon className="size-3" />
          </span>
        ) : null}
        <span className="truncate">{meta?.title ?? "Canvas"}</span>
        {api.id !== "canvas" ? (
          <button
            type="button"
            tabIndex={-1}
            aria-label={`Close ${meta?.title ?? ""}`}
            className="cd-tab-close"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              ctx?.close(api.id as DockPanelId)
            }}
          >
            <XIcon className="size-3" />
          </button>
        ) : null}
      </div>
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
  /* The dock's own box: where a panel's flight is matched and drawn
     (lib/morph.ts), since a panel is a pane beside the canvas the key sits in. */
  const rootRef = React.useRef<HTMLDivElement>(null)
  /* What each open panel was opened from, so closing folds back into it: a
     header button, a step on the canvas. A dock has no single key the way the
     transcript's + is one. */
  const origins = React.useRef(new Map<DockPanelId, HTMLElement>())
  const stackedRef = React.useRef(stacked)
  stackedRef.current = stacked
  const metaRef = React.useRef(meta)
  metaRef.current = meta
  const onOpenRef = React.useRef(onOpenChange)
  onOpenRef.current = onOpenChange

  const open = React.useCallback((id: DockPanelId, from?: Element | null) => {
    const api = apiRef.current
    if (!api) return
    if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
    const existing = api.getPanel(id)
    if (existing) {
      existing.api.setActive()
      return
    }
    /* A panel that is not there yet grows out of whatever asked for it
       (lib/morph.ts): the header button that was pressed, or the canvas key
       every panel is opened from — the honest origin for one nobody pressed
       for (a selected step opening its inspector). */
    const flight = panelFlight(id)
    if (from instanceof HTMLElement) origins.current.set(id, from)
    if (!pending(flight)) takeoff(flight, from instanceof HTMLElement ? from : panelKey(rootRef.current))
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
         overlay is positioned on the container's rect and painted over the
         card border card-dock.css draws there. */
      renderer: "onlyWhenVisible",
      position: card ? { referenceGroup: card.id } : { referencePanel: "canvas", direction: "right" },
      ...(card ? {} : { initialWidth: Math.max(380, Math.min(480, Math.round(api.width * 0.34))) }),
    })
  }, [])

  /* One close door for every panel, whichever ✕ it came from: the header's
     button, the strip tab's own. A panel folds back into whatever opened it —
     the button pressed, else the canvas key — and the fold is taken here,
     before the dock takes the pane away: by the time React unmounts what was
     in it there is no box left to measure (lib/morph.ts, flyCard). */
  const close = React.useCallback((id: DockPanelId) => {
    const panel = apiRef.current?.getPanel(id)
    if (!panel) return
    const root = rootRef.current
    if (root) {
      const box = [...root.querySelectorAll<HTMLElement>("[data-panel-box]")].find((el) => el.dataset.panelBox === id)
      const origin = origins.current.get(id)
      origins.current.delete(id)
      morphOut(box, () => (origin?.isConnected ? origin : null) ?? panelKey(root), true)
    }
    panel.api.close()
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
      {/* `data-morph-scope`: the canvas and its panels are one place a card flies
          across, and the layer below is where the card is drawn (lib/morph.ts). */}
      <div ref={rootRef} data-morph-scope="" className="relative flex h-full min-h-0 flex-1 flex-col">
      <DockviewReact
        className="dock-nested card-dock h-full min-h-0 flex-1"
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
      <div data-morph-layer="" aria-hidden className="morph-layer" />
      </div>
    </DockCtx.Provider>
  )
}
