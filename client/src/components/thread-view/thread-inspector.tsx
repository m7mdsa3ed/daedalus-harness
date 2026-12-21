/* ── The thread inspector ── the column beside a transcript (`ThreadView`),
   with the thread's readings in full: Source Control, Details (which holds the
   agents, the checklist and the context) and Trace. */
import * as React from "react"
import { PanelRightCloseIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useTranscriptJump } from "@/components/thread-view/dormant"
import { PanelRowsSkeleton } from "@/components/ui/skeletons"
import { Empty } from "@/components/empty"
import {
  INSPECTOR_DEFAULT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  inspectorPrefs,
  setInspectorPref,
  type InspectorTab,
} from "@/lib/inspector"
import { cn } from "@/lib/utils"
import type { TurnChanges } from "@/lib/workspace/git-api"
import type { Actions } from "@/lib/actions"
import type { SessionMeta } from "@/lib/settings"
import { workLive, type ThreadState } from "@/lib/store"
import { Count } from "@/components/settings/primitives"
import { buildRows } from "@/lib/transcript-rows"
import { useFeature } from "@/lib/queries/surfaces"
import { activityGroups } from "@/components/thread-view/thread-agents"
import { DetailsTab } from "@/components/thread-view/thread-details"

/* Source control and the Monaco diff are a chunk of their own: a reader who
   never opens Changes never downloads either. */
const SourceControl = React.lazy(() => import("@/components/thread-view/source-control"))
const TracePanel = React.lazy(() => import("@/components/thread-view/trace-panel"))

/**
 * The thread inspector — the column beside the transcript that reads the thread
 * without scrolling it: what the last turn wrote, the subagents, the
 * checklist and what the thread runs on.
 *
 * **It is the chat panel's, never a dock split** — opening a panel never splits
 * the dock, and a column that belongs to one thread has no business being a
 * panel another thread could land beside. `docked` is a grid column of
 * `ThreadView` where the panel is wide; `sheet` is the same column laid over
 * the transcript where it is not. The composer's readings stay the readings;
 * this is where each is read in full.
 */
export function ThreadInspector({
  thread,
  meta,
  changes,
  mode,
  onClose,
  locate,
  maxWidth,
  actions,
}: {
  thread: ThreadState
  meta: SessionMeta
  actions?: Actions
  /** The newest gated turn's changes, picked by `ThreadView` — the same value
      `ChangesIndicator` draws. */
  changes?: TurnChanges
  mode: "docked" | "sheet"
  onClose: () => void
  /** The transcript row an item is drawn in — a subagent nested in a run or
      a workflow is inside a row of its own, and only rows can be scrolled to. */
  locate: (id: string) => string | undefined
  /** How wide the column may be dragged — the panel less a readable
      transcript. */
  maxWidth: number
}) {
  const prefs = inspectorPrefs.use()
  const modelCalls = useFeature("modelCalls")
  /* Rendered inside `ThreadView`'s scroller provider, so a jump is the rail's
     own gesture; a sheet gets out of the way of what it jumped to. */
  const scrollToMessage = useTranscriptJump()
  const onJump = (id: string) => {
    const row = locate(id)
    if (!row) return
    scrollToMessage(row, { align: "start", behavior: "smooth" })
    if (mode === "sheet") onClose()
  }
  const rows = React.useMemo(
    () => buildRows(thread.items, false, workLive(thread)),
    [thread.items, thread.turnActive, thread.background]
  )
  const groups = React.useMemo(() => activityGroups(rows), [rows])
  const running = groups.filter((group) => group.active).length

  /* The divider: the width is the device's (`lib/inspector.ts`), held here
     while dragging and written once on release — the IDE side view's bargain. */
  const [dragWidth, setDragWidth] = React.useState<number | null>(null)
  const clamp = (value: number) =>
    Math.round(
      Math.min(Math.max(INSPECTOR_MIN, value), Math.max(INSPECTOR_MIN, Math.min(INSPECTOR_MAX, maxWidth)))
    )
  const width = clamp(dragWidth ?? prefs.width)

  /* The docked composer is an overlay of the grid root and has to stop at this
     column's edge, drag included — so the live width is published there. */
  const asideRef = React.useRef<HTMLElement>(null)
  React.useLayoutEffect(() => {
    const root = asideRef.current?.parentElement
    if (!root || mode !== "docked") return
    root.style.setProperty("--inspector-w", `${width}px`)
    return () => {
      root.style.removeProperty("--inspector-w")
    }
  }, [mode, width])

  return (
    <aside
      ref={asideRef}
      aria-label="Thread inspector"
      style={mode === "docked" ? { width } : undefined}
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden",
        mode === "docked"
          ? "relative col-start-2 row-span-3 row-start-1 border-l bg-background"
          : "absolute inset-y-0 right-0 z-40 w-[min(24rem,92%)] border-l bg-background"
      )}
    >
      {mode === "docked" && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the inspector"
          title="Drag to resize · double-click to reset"
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.currentTarget.setPointerCapture(event.pointerId)
            setDragWidth(width)
          }}
          onPointerMove={(event) => {
            if (dragWidth === null) return
            const right = event.currentTarget.parentElement?.getBoundingClientRect().right ?? event.clientX
            setDragWidth(clamp(right - event.clientX))
          }}
          onPointerUp={() => {
            if (dragWidth !== null) setInspectorPref("width", dragWidth)
            setDragWidth(null)
          }}
          onDoubleClick={() => setInspectorPref("width", INSPECTOR_DEFAULT)}
          className={cn(
            "absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none transition-colors hover:bg-primary/30",
            dragWidth !== null && "bg-primary/40"
          )}
        />
      )}
      <Tabs
        value={prefs.tab}
        onValueChange={(next) => setInspectorPref("tab", next as InspectorTab)}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <header className="flex shrink-0 items-center gap-1 border-b pt-[var(--dock-content-overlap,0px)] px-1">
          <TabsList variant="line" className="my-1 min-w-0 flex-1 justify-start overflow-x-auto">
            <TabsTrigger value="changes">
              Source Control
              {changes && changes.files.length > 0 && <Count>{changes.files.length}</Count>}
            </TabsTrigger>
            <TabsTrigger value="details">
              Details
              {running > 0 && <Count>{running} running</Count>}
            </TabsTrigger>
            {modelCalls && <TabsTrigger value="trace">Trace</TabsTrigger>}
          </TabsList>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={onClose}
            aria-label="Hide the inspector"
            title="Hide the inspector"
          >
            <PanelRightCloseIcon aria-hidden />
          </Button>
        </header>

        {(["changes", "details", "trace"] as const).map((section) => (
          <TabsContent key={section} value={section} className="flex min-h-0 flex-1 flex-col">
            <ThreadSection section={section} thread={thread} meta={meta} actions={actions} onJump={onJump} />
          </TabsContent>
        ))}
      </Tabs>
    </aside>
  )
}

/** One of the inspector's readings on its own — a tab of the sheet here, a
    panel of its own in the thread dock (`workspace/thread-dock.tsx`), where
    each can be moved and resized beside the transcript. */
export type ThreadSectionKind = "changes" | "details" | "trace"

export function ThreadSection({
  section,
  thread,
  meta,
  actions,
  onJump,
}: {
  section: ThreadSectionKind
  thread: ThreadState
  meta: SessionMeta
  /** Goal and plan usage in Details need them. */
  actions?: Actions
  /** Scroll the transcript to the row holding this item. */
  onJump: (id: string) => void
}) {
  const rows = React.useMemo(
    () => buildRows(thread.items, false, workLive(thread)),
    [thread.items, thread.turnActive, thread.background]
  )

  if (section === "changes")
    return !meta.projectId ? (
      <div className="p-3">
        <Empty>This thread has no project, so there is no worktree to measure.</Empty>
      </div>
    ) : (
      <React.Suspense fallback={<PanelRowsSkeleton rows={5} className="py-1" />}>
        <SourceControl
          projectId={meta.projectId}
          repo={meta.worktree?.path}
        />
      </React.Suspense>
    )
  if (section === "trace")
    return (
      <React.Suspense fallback={<PanelRowsSkeleton rows={5} className="py-1" />}>
        <TracePanel thread={thread} meta={meta} />
      </React.Suspense>
    )
  return <DetailsTab thread={thread} meta={meta} rows={rows} sessionId={meta.id} actions={actions} onJump={onJump} />
}
