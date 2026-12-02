/* ── The phone's tab overview ──
   What the strip's tab-count button and its downward drag open on a phone, in
   place of the bottom-sheet dialog that used to: a full-screen grid of the
   group's tabs, Chrome Android's. It is not a sheet that rises from the bottom
   edge while the finger is at the top — it **grows out of the strip** the
   finger is pulling, a clip that widens from the tab's own pill to the whole
   screen with the cards rising into it, and it follows the finger the whole
   way (`lib/workspace/tab-overview.ts` is the state; `useTabSwipe` in
   dock-surface.tsx feeds it). Let go short of the line and it folds back into
   the tab; past it, or flicked, it opens. Picking a card, Done, Escape, or a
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
import { AgentIcon } from "@/components/entity-icon"
import { PANEL_ICONS, PanelIcon } from "@/components/workspace/panel-kinds"
import { PanelStatusDot } from "@/components/workspace/panel-status-dot"
import { descriptorOf } from "@/components/workspace/dock-context"
import { useLiveSessions } from "@/lib/thread/statuses"
import { useOpenThreads } from "@/lib/workspace/open-threads"
import { activityAt, isListed, relativeAge } from "@/lib/settings"
import { usePanelPinned } from "@/lib/workspace/panel-pins"
import { usePanelStatus } from "@/lib/workspace/panel-status"
import { PANEL_SPECS, isPanelKind } from "@/lib/workspace/panels"
import {
  OVERVIEW_DRAG_PX,
  closeTabOverview,
  dragTabOverview,
  releaseTabOverview,
  settledTabOverview,
  useTabOverview,
  type OverviewOrigin,
} from "@/lib/workspace/tab-overview"
import { cn } from "@/lib/utils"

/** The morph's own ease and length: `--dur-slow` on `--ease-emphasized`. */
const MORPH_MS = 320
const MORPH_EASE = "cubic-bezier(0.16, 1, 0.3, 1)"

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

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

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
  const surfaceRef = React.useRef<HTMLDivElement>(null)
  const { progress: p, dragging, closing } = overview

  /* Landed back in the strip: unmount. The transition's own end is the usual
     signal; the timer covers a reduced-motion reader (no transition at all)
     and a transition the browser skipped. */
  React.useEffect(() => {
    if (!mine || !closing) return
    const timer = window.setTimeout(settledTabOverview, reducedMotion() ? 0 : MORPH_MS + 80)
    return () => window.clearTimeout(timer)
  }, [mine, closing])

  /* Open and still: take focus so Escape and a screen reader land inside. */
  const settledOpen = mine && !dragging && !closing && p === 1
  React.useEffect(() => {
    if (settledOpen) surfaceRef.current?.focus({ preventScroll: true })
  }, [settledOpen])

  /* No tabs left to show and nowhere to open one: nothing to stand over. */
  React.useEffect(() => {
    if (mine && panels.length === 0 && !onNew) closeTabOverview()
  }, [mine, panels.length, onNew])

  /* A pull up on the header folds it back, following the finger like the
     drag that opened it. */
  const fold = React.useRef<{ id: number; y: number; t: number; v: number; py: number } | null>(null)
  const onHeaderDown = (e: React.PointerEvent) => {
    if (e.pointerType !== "touch" || closing) return
    if ((e.target as Element).closest("button")) return
    e.currentTarget.setPointerCapture(e.pointerId)
    fold.current = { id: e.pointerId, y: e.clientY, t: e.timeStamp, v: 0, py: e.clientY }
  }
  const onHeaderMove = (e: React.PointerEvent) => {
    const f = fold.current
    if (!f || e.pointerId !== f.id) return
    const dy = e.clientY - f.y
    if (dy > -8 && !overview.dragging) return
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
    if (overview.dragging) releaseTabOverview(f.v)
  }

  if (!mine) return null

  const origin = overview.origin ?? fallbackOrigin()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const q = 1 - p
  const radius = lerp(origin.height / 2, 0, p)
  const clip = `inset(${origin.top * q}px ${(vw - origin.left - origin.width) * q}px ${(vh - origin.top - origin.height) * q}px ${origin.left * q}px round ${radius}px)`
  const ease = dragging ? "none" : `${MORPH_MS}ms ${MORPH_EASE}`
  /* The contents wait for the box to have room: invisible for the first part
     of the pull, then rising in. */
  const reveal = clamp01((p - 0.2) / 0.6)

  const pick = (panel: IDockviewPanel) => {
    panel.api.setActive()
    closeTabOverview()
  }

  return createPortal(
    <>
      <div
        aria-hidden
        className="fixed inset-0 z-50 bg-black"
        style={{ opacity: p * 0.35, transition: dragging ? "none" : `opacity ${ease}` }}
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
        onTransitionEnd={(e) => {
          if (e.target === e.currentTarget && e.propertyName === "clip-path" && closing) settledTabOverview()
        }}
        className={cn(
          "fixed inset-0 z-50 flex flex-col bg-background text-foreground outline-none",
          closing && "pointer-events-none"
        )}
        style={{ clipPath: clip, transition: dragging ? "none" : `clip-path ${ease}`, willChange: "clip-path" }}
      >
        <div
          className="flex shrink-0 touch-none items-center gap-2 px-3 pb-2"
          style={{
            paddingTop: "max(0.75rem, env(safe-area-inset-top))",
            opacity: reveal,
            transform: `translateY(${-16 * q}px)`,
            transition: dragging ? "none" : `opacity ${ease}, transform ${ease}`,
          }}
          onPointerDown={onHeaderDown}
          onPointerMove={onHeaderMove}
          onPointerUp={onHeaderUp}
          onPointerCancel={onHeaderUp}
        >
          <h2 className="text-base font-semibold">Tabs</h2>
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

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
          <div className="grid grid-cols-2 gap-2.5">
            {panels.map((panel, i) => (
              <OverviewCard
                key={panel.id}
                panel={panel}
                lift={(1 - reveal) * (14 + Math.min(i, 8) * 6)}
                reveal={reveal}
                ease={ease}
                dragging={dragging}
                onPick={() => pick(panel)}
                onClose={() => onClose(panel.id)}
              />
            ))}
          </div>

          {recent.length > 0 && (
            <section
              className="mt-5"
              style={{ opacity: reveal, transition: dragging ? "none" : `opacity ${ease}` }}
            >
              <h3 className="flex h-8 items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
                <HistoryIcon className="size-4" />
                Recent
              </h3>
              <div className="flex flex-col gap-1">
                {recent.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      closeTabOverview()
                      onOpenThread(s.id)
                    }}
                    className="flex min-h-12 items-center gap-2.5 rounded-2xl px-3 text-left active:bg-muted"
                  >
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      <AgentIcon agentId={s.agentId} className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm">{s.title || "Untitled thread"}</span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {relativeAge(activityAt(s))}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>

        {onNew && (
          <div
            className="shrink-0 border-t border-border/60 px-3 pt-2"
            style={{
              paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))",
              opacity: reveal,
              transform: `translateY(${24 * q}px)`,
              transition: dragging ? "none" : `opacity ${ease}, transform ${ease}`,
            }}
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
    </>,
    document.body
  )
}

function OverviewCard({
  panel,
  lift,
  reveal,
  ease,
  dragging,
  onPick,
  onClose,
}: {
  panel: IDockviewPanel
  lift: number
  reveal: number
  ease: string
  dragging: boolean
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
  return (
    <div
      className={cn(
        "relative flex min-h-28 flex-col rounded-2xl bg-card ring-1 ring-border transition-shadow",
        active && "ring-2 ring-primary"
      )}
      style={{
        opacity: reveal,
        transform: `translateY(${lift}px)`,
        transition: dragging ? "none" : `opacity ${ease}, transform ${ease}`,
      }}
    >
      <button
        type="button"
        aria-current={active ? "true" : undefined}
        onClick={onPick}
        className="flex min-w-0 flex-1 flex-col gap-2 rounded-2xl p-3 pr-10 text-left active:bg-muted"
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-muted">
          {descriptor ? (
            <PanelIcon panel={descriptor} className="size-4" />
          ) : (
            Icon && <Icon className="size-4 text-muted-foreground" />
          )}
        </span>
        <span className={cn("line-clamp-3 text-sm font-medium", status?.tone === "running" && "harness-shimmer")}>
          {title}
        </span>
        {status && (
          <span className="mt-auto flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <PanelStatusDot status={status} aria-hidden role={undefined} />
            <span className="truncate">{status.label}</span>
          </span>
        )}
      </button>
      {/* Beside the card's button, not inside it: closing never switches. */}
      {pinned ? (
        <span className="absolute top-1.5 right-1.5 flex size-9 items-center justify-center">
          <PinIcon aria-label="Pinned" className="size-3.5 text-muted-foreground" />
        </span>
      ) : (
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Close ${title}`}
          onClick={onClose}
          className="absolute top-1 right-1 text-muted-foreground"
        >
          <XIcon />
        </Button>
      )}
    </div>
  )
}
