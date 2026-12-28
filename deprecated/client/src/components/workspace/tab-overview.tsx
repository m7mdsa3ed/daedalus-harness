/* ── The phone's tab overview ──
   What the strip's downward drag (and "All tabs" in the tab's menu) opens on a phone, in
   place of the bottom-sheet dialog that used to: a full-screen list of the
   group's tabs, drawn as the sidebar draws threads (its ground, its rows,
   its status colours) so the two lists read as one. It is not a sheet that rises from the bottom
   edge while the finger is at the top — it **is the tab** the finger is
   pulling: the box grows from the tab's own pill to the whole screen with its foot
   under the finger, and the pill itself travels to its row in the list, its mark
   and its title each going to their place in the row, while the real tab and
   the real row wait unseen at either end. The other rows open out of it as it comes
   down, and New tab stands on the box's foot (`lib/workspace/overview-shape.ts` has
   the numbers). It follows the finger the whole way, then a spring carries it on from the finger's own speed (`lib/workspace/tab-overview.ts` is the state; `useTabSwipe` in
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
import { OVERVIEW_DRAG_PX, boxAt, clamp01, lerp, rowAbove, rowBelow, tabAt, type Box } from "@/lib/workspace/overview-shape"
import {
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

/* ── What the tab and its row have in common ──
   The mark and the title are the same two things drawn the same way at both ends,
   so each travels as one object, from its place in the tab to its place in the row.
   Only what one end shows and the other does not fades: the tab's menu key, the
   row's close, its project, its status dot (a phone's tab has that under the key). */
type Shared = "mark" | "title"
const IN_TAB: Record<Shared, (tab: Element) => Element | null | undefined> = {
  mark: (tab) => tab.querySelector("[data-tab-mark]")?.lastElementChild,
  title: (tab) => tab.querySelector("[data-tab-text]"),
}
const IN_ROW: Record<Shared, (row: Element, tab: Element) => Element | null | undefined> = {
  /* A thread's mark is a pair here (its agent and its project). In a tab it is the
     agent alone, or the same pair where the reader asks for it (`tabProjectIcon`),
     and then the pair travels whole. */
  mark: (row, tab) =>
    row.querySelector(
      IN_TAB.mark(tab)?.matches("[data-mark-pair]")
        ? '[data-overview-mark="chat"] > :first-child'
        : '[data-overview-mark="chat"] > * > :first-child, [data-overview-mark="panel"] > :first-child'
    ),
  title: (row) => row.querySelector("[data-overview-title]"),
}

type Carried = {
  what: Shared
  node: HTMLElement | SVGElement
  inRow: Element
  /** Against the tab's own corner, and the row's. */
  from: Box
  to: Box
  weight: [number, number]
  size: [number, number]
}

const boxOf = (el: Element, base: { left: number; top: number }): Box => {
  const r = el.getBoundingClientRect()
  return { left: r.left - base.left, top: r.top - base.top, width: r.width, height: r.height }
}

/** What the tab in front stands on: its own ground, or the strip's slab while that
    is still on its way to it. */
function groundOf(tab: HTMLElement): string {
  const clear = (color: string) => color === "transparent" || /[,/] ?0\)$/.test(color)
  const own = getComputedStyle(tab).backgroundColor
  if (!clear(own)) return own
  const slab = tab.closest(".dv-tabs-and-actions-container")?.querySelector(".dock-tab-slab")
  const under = slab ? getComputedStyle(slab).backgroundColor : own
  return clear(under) ? "var(--sidebar-accent)" : under
}

function carry(what: Shared, tab: HTMLElement, row: HTMLElement): Carried | null {
  const [a, b] = [IN_TAB[what](tab), IN_ROW[what](row, tab)]
  if (!a || !b) return null
  const from = boxOf(a, tab.getBoundingClientRect())
  const to = boxOf(b, row.getBoundingClientRect())
  /* The strip fades a long title out under its keys; here it stops short of them. */
  const keys = what === "title" ? tab.querySelector("[data-tab-controls]") : null
  if (keys) from.width = Math.min(from.width, boxOf(keys, tab.getBoundingClientRect()).left - from.left)
  if (from.width < 1 || to.width < 1) return null
  const node = b.cloneNode(true) as HTMLElement | SVGElement
  Object.assign(node.style, { position: "absolute", left: "0", top: "0", margin: "0", maxWidth: "none", transformOrigin: "0 0" })
  node.style.width = `${to.width}px`
  node.style.height = `${to.height}px`
  const [was, is] = [getComputedStyle(a), getComputedStyle(b)]
  if (what === "title") node.style.lineHeight = `${to.height}px`
  node.style.color = is.color
  return {
    what,
    node,
    inRow: b,
    from,
    to,
    weight: [Number(was.fontWeight) || 400, Number(is.fontWeight) || 400],
    size: [parseFloat(was.fontSize), parseFloat(is.fontSize)],
  }
}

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

/* Unseen until the first `apply` places it. */
const UNPLACED: React.CSSProperties = { clipPath: "inset(50%)" }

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
  const windowRef = React.useRef<HTMLDivElement>(null)
  const headerRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLUListElement>(null)
  const recentRef = React.useRef<HTMLElement>(null)
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const footerRef = React.useRef<HTMLDivElement>(null)

  /* Every frame of the morph is written here, straight to the DOM: the spring
     and the finger move the progress at display rate, and a React render per
     frame (the whole list, every row's hooks) is what made it stutter. Nothing
     here has a CSS transition, so the spring is the only clock. */
  const origin = overview.origin
  const hasFooter = !!onNew
  /* Bumped when the tab in front changes under the open overview (a pick): the
     ghost is rebuilt between the new tab and its row, so folding away after a
     pick carries the picked row up into the strip. */
  const [epoch, setEpoch] = React.useState(0)
  React.useLayoutEffect(() => {
    if (!mine) return
    /* The tab as it stands now: the strip's one tab is whichever is in front. */
    const pill = activeTabOf(origin?.strip)
    const live = pill?.getBoundingClientRect()
    let o: Box = live && live.width >= 1 && live.height >= 1 ? live : (origin ?? fallbackOrigin())

    /* ── The tab becomes its row ──
       One ghost from the pill's box to the row's, on the overview's own progress
       instead of a clock, because a finger can hold it half way. It is a ground that
       turns from the tab's into the row's, the parts both ends share (`Shared`), and
       under them what is left of each end, fading. The real tab waits unseen under
       an animation (nothing to undo, and React's `style` is never written over) and
       the real row takes over when the ghost stands on it. */
    const surface = surfaceRef.current
    const rows = [...(listRef.current?.children ?? [])] as HTMLElement[]
    const at = rows.findIndex((el) => el.querySelector('[aria-current="true"]'))
    const row = rows[at] ?? null
    let ghost: HTMLElement | null = null
    let leaving: HTMLElement | null = null
    let arriving: HTMLElement | null = null
    let carried: Carried[] = []
    let hold: Animation | null = null
    let fromRadius = 0
    let toRadius = 0
    let ground = ""
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    row?.scrollIntoView({ block: "nearest" })
    if (surface && pill && live && live.width >= 1 && row && !still && typeof pill.animate === "function") {
      const tabCopy = snapshotOf(pill)
      const rowCopy = copyOf(row)
      if (tabCopy && rowCopy) {
        const paneOf = (node: HTMLElement) => {
          const box = document.createElement("div")
          box.className = "morph-pane"
          box.style.width = box.style.height = "100%"
          box.append(node)
          return box
        }
        carried = (["mark", "title"] as const).flatMap((what) => carry(what, pill, row) ?? [])
        for (const { what } of carried)
          for (const twin of [IN_TAB[what](tabCopy), IN_ROW[what](rowCopy, tabCopy)])
            (twin as HTMLElement | SVGElement | null | undefined)?.style.setProperty("visibility", "hidden")
        /* Both stand on the ghost's ground, not on their own. */
        tabCopy.style.backgroundColor = "transparent"
        rowCopy.querySelector<HTMLElement>("[aria-current]")?.style.setProperty("background-color", "transparent")
        ground = groundOf(pill)
        ghost = document.createElement("div")
        ghost.className = "morph-ghost"
        ghost.inert = true
        ghost.setAttribute("aria-hidden", "true")
        leaving = paneOf(tabCopy)
        arriving = paneOf(rowCopy)
        /* Under the panes: a project's tile overlaps its agent's mark. */
        ghost.append(...carried.map((part) => part.node), leaving, arriving)
        surface.append(ghost)
        fromRadius = Math.min(radiusOf(pill), live.height / 2)
        toRadius = radiusOf(row)
        hold = pill.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 1000, fill: "both" })
        hold.pause()
      }
    }

    /* Where everything stands when the overview is open. Read once, and again as it
       leaves that rest (the list may have been scrolled, the phone turned): nothing
       below is measured while it moves. From layout, not from rects, because a row
       may still be wearing the offset of the frame before. */
    let tops: number[] = []
    let home: Box = { top: 0, left: 0, width: 0, height: 0 }
    let recentTop = 0
    const measure = () => {
      const scrolled = scrollRef.current?.scrollTop ?? 0
      tops = rows.map((el) => el.offsetTop - scrolled)
      recentTop = (recentRef.current?.offsetTop ?? 0) - scrolled
      const own = row ?? rows[0]
      home = own
        ? { top: own.offsetTop - scrolled, left: own.offsetLeft, width: own.offsetWidth, height: own.offsetHeight }
        : { top: headerRef.current?.offsetHeight ?? 0, left: 8, width: window.innerWidth - 16, height: 44 }
      const tab = pill?.getBoundingClientRect()
      if (tab && tab.width >= 1 && tab.height >= 1) o = tab
      if (row) {
        const base = row.getBoundingClientRect()
        for (const part of carried) part.to = boxOf(part.inRow, base)
      }
    }
    measure()

    let resting = false
    let promoted = false
    const apply = (p: number) => {
      const surface = surfaceRef.current
      if (!surface) return
      if (resting && p < 1) measure()
      resting = p >= 1
      const vw = window.innerWidth
      const vh = window.innerHeight
      /* The rounded box is the ground's own shape, and what lies on it is cut by a
         plain rectangle. One rounded clip over the lot was a mask the size of the
         screen, drawn again every frame, and it cost a phone the most of anything here. */
      const box = boxAt(o, vw, vh, p)
      const inset = `${box.top}px ${box.right}px ${box.bottom}px ${box.left}px`
      if (groundRef.current) {
        groundRef.current.style.inset = inset
        groundRef.current.style.borderRadius = `${box.radius}px`
        /* Whole within the first few pixels: a ground still see-through as it is
           pulled shows the page through it, brighter and darker with the finger. */
        groundRef.current.style.opacity = String(clamp01(p / 0.06))
      }
      if (windowRef.current) windowRef.current.style.clipPath = p >= 1 ? "none" : `inset(${inset})`
      /* Set early and then held, for the same reason: a dim tied to the whole
         travel made the page behind pulse with every wobble of the finger. */
      if (scrimRef.current) scrimRef.current.style.opacity = String(0.2 * clamp01(p / 0.2))

      const parts = [headerRef.current, recentRef.current, footerRef.current, ...rows]
      if (promoted !== p < 1) {
        promoted = p < 1
        for (const el of parts) if (el) el.style.willChange = promoted ? "transform, opacity" : "auto"
      }
      const put = (el: HTMLElement | null, y: number, seen: number) => {
        if (!el) return
        el.style.opacity = String(seen)
        el.style.transform = p >= 1 ? "none" : `translateY(${y}px)`
      }
      const tab = tabAt(o, home, p)
      /* The header is what the tab uncovers as it comes down. */
      const clear = clamp01((tab.top - o.top) / Math.max(1, Math.min(home.top - o.top, 48)))
      const reveal = Math.min(clear, clamp01((p - 0.15) / 0.5))
      put(headerRef.current, -8 * (1 - reveal), reveal)
      /* The rest of the list opens out of the travelling tab, whichever row is its. */
      const middle = Math.max(0, at)
      for (let i = 0; i < rows.length; i++) {
        /* The ghost's row does not move: it is the tab, arriving. */
        if (ghost && i === at) put(rows[i], 0, p >= 1 ? 1 : 0)
        else {
          const { y, seen } =
            i < middle ? rowAbove(tab.top, home.top, tops[0], tops[i]) : rowBelow(tab.top, home.top, tops[i], Math.min(i - middle, 8), p)
          put(rows[i], y, seen)
        }
      }
      put(recentRef.current, rowBelow(tab.top, home.top, recentTop, 8, p).y, clamp01((p - 0.5) / 0.45))
      /* Stands on the box's own foot, and comes down with it. */
      put(footerRef.current, -box.bottom, clamp01((p - 0.55) / 0.35))
      if (footerRef.current) footerRef.current.style.borderRadius = `0 0 ${box.radius}px ${box.radius}px`

      if (ghost && leaving && arriving) {
        ghost.style.visibility = p >= 1 ? "hidden" : "visible"
        if (p >= 1) return
        ghost.style.transform = `translate3d(${tab.left}px, ${tab.top}px, 0)`
        ghost.style.width = `${tab.width}px`
        ghost.style.height = `${tab.height}px`
        ghost.style.borderRadius = `${lerp(fromRadius, toRadius, p)}px`
        ghost.style.backgroundColor = `color-mix(in oklab, var(--sidebar-accent) ${p * 100}%, ${ground})`
        /* Lifted off the page mid-flight, flat at both ends. */
        ghost.style.setProperty("--morph-lift", String(Math.sin(Math.PI * p)))
        leaving.style.opacity = String(clamp01(1 - p / 0.3))
        arriving.style.opacity = String(clamp01((p - 0.45) / 0.4))
        for (const { what, node, from, to, weight, size } of carried) {
          const x = lerp(from.left, to.left, p)
          const middle = lerp(from.top + from.height / 2, to.top + to.height / 2, p)
          if (what === "title") {
            node.style.width = `${lerp(from.width, to.width, p)}px`
            node.style.fontSize = `${lerp(size[0], size[1], p)}px`
            /* In steps: every weight is a font of its own to cut, and a new one per
               frame was most of what a frame cost. */
            node.style.fontWeight = String(Math.round(lerp(weight[0], weight[1], p) / 25) * 25)
            node.style.transform = `translate(${x}px, ${middle - to.height / 2}px)`
          } else {
            const scale = lerp(from.width / to.width, 1, p)
            node.style.transform = `translate(${x}px, ${middle - (to.height * scale) / 2}px) scale(${scale})`
          }
        }
      }
    }
    const unsubscribe = subscribeOverviewProgress(apply)
    return () => {
      unsubscribe()
      ghost?.remove()
      hold?.cancel()
    }
    /* Re-subscribing on a list change writes the new rows' styles at once. Whether
       there is a footer, never `onNew` itself: the strip makes a new one on every
       render, and each took the ghost down and built it again mid-flight. */
  }, [mine, origin, panels.length, recent.length, hasFooter, epoch])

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
      >
        <div ref={groundRef} aria-hidden className="absolute inset-0 bg-sidebar opacity-0" />
        <div ref={windowRef} className="relative flex min-h-0 flex-1 flex-col" style={UNPLACED}>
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

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-4">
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
            className="shrink-0 border-t border-sidebar-border bg-sidebar px-3 pt-2 opacity-0"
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
        <span className="contents" data-overview-mark={descriptor?.kind === "chat" ? "chat" : "panel"}>
          {descriptor ? <PanelIcon panel={descriptor} className="size-4" /> : Icon && <Icon className="text-muted-foreground" />}
        </span>
        {/* The status is the title's colour, as on a sidebar row: amber while
            it waits on you, a shimmer while a turn runs. A stopped or dirty
            tab keeps the quiet dot after it. */}
        <span
          data-overview-title=""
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
