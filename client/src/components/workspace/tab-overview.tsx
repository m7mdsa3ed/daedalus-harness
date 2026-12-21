/* ── The phone's tab overview ──
   What the strip's downward drag (and "All tabs" in the tab's menu) opens on a phone, in
   place of the bottom-sheet dialog that used to: a full-screen list of the
   group's tabs, drawn as the sidebar draws threads (its ground, its rows,
   its status colours) so the two lists read as one. It is not a sheet that rises from the bottom
   edge while the finger is at the top — it **is the tab** the finger is
   pulling, morphed (lib/morph.ts): the box grows from the tab's own pill to the
   whole screen, and the pill itself travels to its row in the list — one ghost
   carrying a copy of the tab that fades out and a copy of the row that fades
   in, while the real tab and the real row wait unseen at either end. The other
   rows rise in around it. It follows the finger the whole
   way, then a spring carries it on from the finger's own speed (`lib/workspace/tab-overview.ts` is the state; `useTabSwipe` in
   dock-surface.tsx feeds it). Let go short of the line and it folds back into
   the tab; past it, or flicked, it opens. Picking a row, Done, Escape, or a
   pull up on its header fold it back into the strip the same way.

   The desktop keeps the centred dialog (`TabGrid`, tab-actions.tsx): there is
   no strip to pull there, and a screen-sized grid of three tabs is a lot of
   nothing. */
import * as React from "react"
import { createPortal } from "react-dom"
import type { IDockviewPanel } from "dockview-react"
import { ChevronUpIcon, HistoryIcon, PinIcon, PlusIcon, XIcon } from "lucide-react"

import { Count } from "@/components/settings/primitives"
import { Button } from "@/components/ui/button"
import { ChatPanelIcon, PANEL_ICONS, PanelIcon } from "@/components/workspace/panel-kinds"
import { PanelStatusDot } from "@/components/workspace/panel-status-dot"
import { descriptorOf } from "@/components/workspace/dock-context"
import { useLiveSessions } from "@/lib/thread/statuses"
import { useOpenThreads } from "@/lib/workspace/open-threads"
import { activityAt, isListed, relativeAge } from "@/lib/settings"
import { usePanelPinned } from "@/lib/workspace/panel-pins"
import { usePanelStatus } from "@/lib/workspace/panel-status"
import { PANEL_SPECS, isPanelKind } from "@/lib/workspace/panels"
import { copyOf, radiusOf, snapshotOf } from "@/lib/morph"
import {
  OVERVIEW_DRAG_PX,
  activeTabOf,
  closeTabOverview,
  dragTabOverview,
  releaseTabOverview,
  subscribeOverviewProgress,
  useTabOverview,
  type OverviewOrigin,
} from "@/lib/workspace/tab-overview"
import { cn } from "@/lib/utils"

/* The sidebar's own row and group label (`SidebarMenuButton`,
   `SidebarGroupLabel`), a touch taller for a finger: the overview is the
   phone's thread list for what is open, so it reads like the one beside it. */
const ROW =
  "flex h-11 w-full min-w-0 items-center gap-2.5 rounded-lg px-3 text-left text-sm outline-hidden transition-colors ring-sidebar-ring focus-visible:ring-2 active:bg-sidebar-accent active:text-sidebar-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0"
const GROUP_LABEL =
  "flex h-8 items-center gap-2 px-3 text-xs font-medium text-sidebar-foreground/70 [&>svg]:size-4 [&>svg]:shrink-0"

const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const clamp01 = (n: number) => Math.min(1, Math.max(0, n))

/** Recents, as the sidebar draws them: listed threads with no tab open,
    newest activity first. Read only while `open`. Shared with the desktop
    dialog so the two lists cannot disagree. */
export function useRecentThreads(open: boolean, limit = 6) {
  const sessions = useLiveSessions()
  const openIds = useOpenThreads()
  return React.useMemo(() => {
    if (!open) return []
    const taken = new Set(openIds)
    return sessions
      .filter((s) => isListed(s) && !s.deletedAt && !taken.has(s.id))
      .sort((a, b) => activityAt(b) - activityAt(a))
      .slice(0, limit)
  }, [open, sessions, openIds, limit])
}

/* Where the morph starts when nothing measured a strip: a pill under the
   status bar, as wide as a phone's strip. */
function fallbackOrigin(): OverviewOrigin {
  const w = window.innerWidth
  return { top: 8, left: 56, width: Math.max(0, w - 112), height: 36 }
}

const SURFACE_STYLE: React.CSSProperties = { clipPath: "inset(50%)" }

export function TabOverview({
  group,
  panels,
  onClose,
  onCloseAll,
  onNew,
  onOpenThread,
}: {
  group: string
  panels: IDockviewPanel[]
  onClose: (id: string) => void
  onCloseAll: () => void
  onNew?: () => void
  onOpenThread: (id: string) => void
}) {
  const overview = useTabOverview()
  const mine = overview.group === group
  const recent = useRecentThreads(mine)
  const { phase, settled } = overview
  const dragging = phase === "dragging"
  const closing = phase === "closing"

  const scrimRef = React.useRef<HTMLDivElement>(null)
  const surfaceRef = React.useRef<HTMLDivElement>(null)
  const groundRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const headerRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLUListElement>(null)
  const recentRef = React.useRef<HTMLElement>(null)
  const footerRef = React.useRef<HTMLDivElement>(null)

  /* Every frame of the morph is written here, straight to the DOM: the spring
     and the finger move the progress at display rate, and a React render per
     frame (the whole list, every row's hooks) is what made it stutter. Nothing
     here has a CSS transition, so the spring is the only clock. */
  const origin = overview.origin
  /* Bumped when the tab in front changes under the open overview (a pick): the
     ghost is rebuilt between the new tab and its row, so folding away after a
     pick carries the picked row up into the strip. */
  const [epoch, setEpoch] = React.useState(0)
  React.useLayoutEffect(() => {
    if (!mine) return
    /* The tab as it stands now: the strip's one tab is whichever is in front. */
    const pill = activeTabOf(origin?.strip)
    const live = pill?.getBoundingClientRect()
    const o = live && live.width >= 1 && live.height >= 1 ? live : (origin ?? fallbackOrigin())

    /* ── The tab becomes its row ──
       The morph proper, as `fly` draws one (lib/morph.ts) but on the overview's
       own progress instead of a clock, because a finger can hold it half way:
       one ghost from the pill's box to the row's, the tab's copy gone by half
       way and the row's whole a little later. The real tab waits unseen under
       an animation (nothing to undo, and React's `style` is never written
       over) and the real row takes over when the ghost stands on it. */
    const surface = surfaceRef.current
    const row =
      listRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.closest<HTMLElement>("li") ?? null
    let ghost: HTMLElement | null = null
    let leaving: HTMLElement | null = null
    let arriving: HTMLElement | null = null
    let hold: Animation | null = null
    let fromRadius = 0
    let toRadius = 0
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    if (surface && pill && live && live.width >= 1 && row && !still && typeof pill.animate === "function") {
      row.scrollIntoView({ block: "nearest" })
      const tabCopy = snapshotOf(pill)
      const rowCopy = copyOf(row)
      if (tabCopy && rowCopy) {
        const paneOf = (node: HTMLElement, width: number, height: number) => {
          const box = document.createElement("div")
          box.className = "morph-pane"
          box.style.width = `${width}px`
          box.style.height = `${height}px`
          box.style.transformOrigin = "0 0"
          box.append(node)
          return box
        }
        ghost = document.createElement("div")
        ghost.className = "morph-ghost"
        ghost.inert = true
        ghost.setAttribute("aria-hidden", "true")
        leaving = paneOf(tabCopy, live.width, live.height)
        arriving = paneOf(rowCopy, row.offsetWidth, row.offsetHeight)
        ghost.append(leaving, arriving)
        surface.append(ghost)
        fromRadius = Math.min(radiusOf(pill), live.height / 2)
        toRadius = radiusOf(row)
        hold = pill.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 1000, fill: "both" })
        hold.pause()
      }
    }

    const apply = (p: number) => {
      const surface = surfaceRef.current
      if (!surface) return
      const vw = window.innerWidth
      const vh = window.innerHeight
      const q = 1 - p
      const top = o.top * q
      const right = (vw - o.left - o.width) * q
      const bottom = (vh - o.top - o.height) * q
      const left = o.left * q
      /* The box is the tab: it keeps the pill's full rounding while it is still
         small and squares off only as it reaches the screen's edges, so the
         shape reads as one object stretching, not a rectangle being uncovered. */
      const radius = lerp(o.height / 2, 0, clamp01((p - 0.6) / 0.4) ** 2)
      surface.style.clipPath = `inset(${top}px ${right}px ${bottom}px ${left}px round ${radius}px)`
      /* The ground arrives fast but not at once: at the very start the tab under
         it shows through, so nothing white flashes over the strip. */
      if (groundRef.current) groundRef.current.style.opacity = String(clamp01(p / 0.22))
      if (scrimRef.current) scrimRef.current.style.opacity = String(p * 0.35)
      /* The contents ride inside the box: pinned to its top edge and scaled
         from the strip's centre, so they grow with the shape instead of being
         revealed by it. */
      if (contentRef.current) {
        contentRef.current.style.transformOrigin = `${o.left + o.width / 2}px 0px`
        contentRef.current.style.transform = `translateY(${top * 0.6}px) scale(${lerp(0.9, 1, p)})`
      }
      const reveal = clamp01((p - 0.25) / 0.55)
      if (headerRef.current) {
        headerRef.current.style.opacity = String(reveal)
        headerRef.current.style.transform = `translateY(${-10 * (1 - reveal)}px)`
      }
      /* Each row has its own window of the progress, so the list fills top-down
         whether a finger or the spring is moving it. */
      const rows = listRef.current?.children
      if (rows)
        for (let i = 0; i < rows.length; i++) {
          const step = Math.min(i, 10)
          const own = clamp01((p - 0.3 - step * 0.035) / 0.45)
          const el = rows[i] as HTMLElement
          /* The ghost's row does not rise in: it is the tab, arriving. */
          if (ghost && el === row) {
            el.style.opacity = p >= 1 ? "1" : "0"
            el.style.transform = "none"
            continue
          }
          el.style.opacity = String(own)
          el.style.transform = `translateY(${(1 - own) * (10 + step * 4)}px)`
        }
      const late = clamp01((p - 0.5) / 0.45)
      if (recentRef.current) recentRef.current.style.opacity = String(late)
      if (footerRef.current) {
        footerRef.current.style.opacity = String(late)
        footerRef.current.style.transform = `translateY(${20 * (1 - late)}px)`
      }
      if (ghost && row && leaving && arriving) {
        if (p >= 1) ghost.style.visibility = "hidden"
        else {
          /* Read after the writes above, every frame: the row rides the
             contents' own scale and offset, so where it is depends on `p`. */
          const at = row.getBoundingClientRect()
          const width = Math.max(1, lerp(o.width, at.width, p))
          const height = Math.max(1, lerp(o.height, at.height, p))
          ghost.style.visibility = "visible"
          ghost.style.transform = `translate3d(${lerp(o.left, at.left, p)}px, ${lerp(o.top, at.top, p)}px, 0)`
          ghost.style.width = `${width}px`
          ghost.style.height = `${height}px`
          ghost.style.borderRadius = `${Math.min(lerp(fromRadius, toRadius, p), Math.min(width, height) / 2)}px`
          /* Lifted off the page mid-flight, flat at both ends. */
          ghost.style.setProperty("--morph-lift", String(Math.sin(Math.PI * p)))
          leaving.style.opacity = String(Math.max(0, 1 - p / 0.5))
          arriving.style.opacity = String(Math.min(1, p / 0.7))
          arriving.style.transform = `scale(${at.width / Math.max(1, row.offsetWidth)})`
        }
      }
    }
    const unsubscribe = subscribeOverviewProgress(apply)
    return () => {
      unsubscribe()
      ghost?.remove()
      hold?.cancel()
    }
    /* Re-subscribing on a list change writes the new rows' styles at once. */
  }, [mine, origin, panels.length, recent.length, onNew, epoch])

  /* Open and at rest: take focus so Escape and a screen reader land inside. */
  const settledOpen = mine && settled
  React.useEffect(() => {
    if (settledOpen) surfaceRef.current?.focus({ preventScroll: true })
  }, [settledOpen])

  /* No tabs left to show and nowhere to open one: nothing to stand over. */
  React.useEffect(() => {
    if (mine && panels.length === 0 && !onNew) closeTabOverview()
  }, [mine, panels.length, onNew])

  /* A pull up on the header folds it back, following the finger like the
     drag that opened it. */
  const fold = React.useRef<{ id: number; y: number; t: number; v: number; py: number; moving: boolean } | null>(null)
  const onHeaderDown = (e: React.PointerEvent) => {
    if (e.pointerType !== "touch" || closing) return
    if ((e.target as Element).closest("button")) return
    e.currentTarget.setPointerCapture(e.pointerId)
    fold.current = { id: e.pointerId, y: e.clientY, t: e.timeStamp, v: 0, py: e.clientY, moving: false }
  }
  const onHeaderMove = (e: React.PointerEvent) => {
    const f = fold.current
    if (!f || e.pointerId !== f.id) return
    const dy = e.clientY - f.y
    if (dy > -8 && !f.moving) return
    f.moving = true
    const dt = e.timeStamp - f.t
    if (dt >= 32) {
      f.v = (e.clientY - f.py) / dt
      f.py = e.clientY
      f.t = e.timeStamp
    }
    dragTabOverview(group, 1 + Math.min(0, dy) / OVERVIEW_DRAG_PX)
  }
  const onHeaderUp = (e: React.PointerEvent) => {
    const f = fold.current
    if (!f || e.pointerId !== f.id) return
    fold.current = null
    // Upwards is negative clientY velocity, which is already "towards closed".
    if (f.moving) releaseTabOverview(f.v)
  }

  if (!mine) return null

  const pick = (panel: IDockviewPanel) => {
    panel.api.setActive()
    closeTabOverview()
    /* A frame on, when the strip shows the picked tab: the fold is re-aimed
       from the picked row to it. The ghost's tab copy is unseen this early in
       a fold, so the swap is not either. */
    requestAnimationFrame(() => setEpoch((n) => n + 1))
  }

  return createPortal(
    <>
      <div
        ref={scrimRef}
        aria-hidden
        className="fixed inset-0 z-50 bg-black opacity-0"
        onClick={closeTabOverview}
      />
      <div
        ref={surfaceRef}
        role="dialog"
        aria-modal
        aria-label={`Tabs, ${panels.length} open`}
        tabIndex={-1}
        data-tab-overview=""
        onKeyDown={(e) => {
          if (e.key !== "Escape") return
          e.stopPropagation()
          closeTabOverview()
        }}
        className={cn(
          "fixed inset-0 z-50 flex flex-col overflow-hidden text-sidebar-foreground outline-none",
          (closing || dragging) && "pointer-events-none"
        )}
        style={SURFACE_STYLE}
      >
        <div ref={groundRef} aria-hidden className="absolute inset-0 bg-sidebar opacity-0" />
        <div ref={contentRef} className="relative flex min-h-0 flex-1 flex-col will-change-transform">
        <div
          ref={headerRef}
          className="pointer-events-auto flex shrink-0 touch-none items-center gap-2 px-3 pb-2 opacity-0"
          style={{ paddingTop: "max(0.75rem, env(safe-area-inset-top))" }}
          onPointerDown={onHeaderDown}
          onPointerMove={onHeaderMove}
          onPointerUp={onHeaderUp}
          onPointerCancel={onHeaderUp}
        >
          <h2 className="ps-1 text-base font-semibold">Tabs</h2>
          <Count>{panels.length}</Count>
          <div className="ml-auto flex items-center gap-1">
            {panels.length > 1 && (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                onClick={() => {
                  closeTabOverview()
                  onCloseAll()
                }}
              >
                Close all
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={closeTabOverview} aria-label="Done, back to the tab">
              <ChevronUpIcon />
              Done
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-4">
          <ul ref={listRef} className="flex flex-col gap-0.5" aria-label="Open tabs">
            {panels.map((panel) => (
              <OverviewRow
                key={panel.id}
                panel={panel}
                onPick={() => pick(panel)}
                onClose={() => onClose(panel.id)}
              />
            ))}
          </ul>

          {recent.length > 0 && (
            <section ref={recentRef} className="mt-4 opacity-0">
              <h3 className={GROUP_LABEL}>
                <HistoryIcon />
                Recent
              </h3>
              <ul className="flex flex-col gap-0.5">
                {recent.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      onClick={() => {
                        closeTabOverview()
                        onOpenThread(s.id)
                      }}
                      className={cn(ROW, "pr-3")}
                    >
                      <ChatPanelIcon agentId={s.agentId} projectId={s.projectId} className="size-4" />
                      <span className="min-w-0 flex-1 truncate">{s.title || "Untitled thread"}</span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        {relativeAge(activityAt(s))}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        {onNew && (
          <div
            ref={footerRef}
            className="shrink-0 border-t border-sidebar-border px-3 pt-2 opacity-0"
            style={{ paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
          >
            <Button
              variant="secondary"
              size="lg"
              className="w-full"
              onClick={() => {
                closeTabOverview()
                onNew()
              }}
            >
              <PlusIcon />
              New tab
            </Button>
          </div>
        )}
        </div>
      </div>
    </>,
    document.body
  )
}

function OverviewRow({
  panel,
  onPick,
  onClose,
}: {
  panel: IDockviewPanel
  onPick: () => void
  onClose: () => void
}) {
  const kind = panel.api.component
  const Icon = isPanelKind(kind) ? PANEL_ICONS[kind] : null
  const descriptor = descriptorOf(panel)
  const title = panel.title ?? (isPanelKind(kind) ? PANEL_SPECS[kind].defaultTitle : "Panel")
  const status = usePanelStatus(panel.id)
  const pinned = usePanelPinned(panel.id)
  const active = panel.api.isActive
  const waiting = status?.tone === "attention"
  return (
    /* Its opacity and offset are the morph's, written by the surface. */
    <li className="relative opacity-0">
      <button
        type="button"
        aria-current={active ? "true" : undefined}
        aria-label={status ? `${title}, ${status.label}` : title}
        onClick={onPick}
        className={cn(
          ROW,
          "pr-12",
          active && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
          /* The sidebar's wash for a thread waiting on the reader; the active
             row keeps its own selected ground. */
          !active && waiting && "bg-warning/10 active:bg-warning/15"
        )}
      >
        {descriptor ? <PanelIcon panel={descriptor} className="size-4" /> : Icon && <Icon className="text-muted-foreground" />}
        {/* The status is the title's colour, as on a sidebar row: amber while
            it waits on you, a shimmer while a turn runs. A stopped or dirty
            tab keeps the quiet dot after it. */}
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            waiting && "text-warning",
            status?.tone === "running" && "harness-shimmer"
          )}
        >
          {title}
        </span>
        {status && status.tone !== "attention" && (
          <PanelStatusDot status={status} aria-hidden role={undefined} />
        )}
      </button>
      {/* Beside the row's button, not inside it: closing never switches. */}
      {pinned ? (
        <span className="pointer-events-none absolute inset-y-0 right-1 flex w-10 items-center justify-center">
          <PinIcon aria-label="Pinned" className="size-3.5 text-muted-foreground" />
        </span>
      ) : (
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Close ${title}`}
          onClick={onClose}
          className="absolute top-1/2 right-1 size-9 -translate-y-1/2 rounded-md text-muted-foreground hover:bg-sidebar-border"
        >
          <XIcon />
        </Button>
      )}
    </li>
  )
}
