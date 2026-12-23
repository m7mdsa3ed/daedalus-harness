/* ── A dock tab's hover card ──
   The sidebar's card for the panel a tab stands for: a thread's is the very card
   its row opens (`ThreadInfoCard`), and every other kind is the same
   `ReadingCard` with the facts that kind has. Mounted only while it is open, so
   none of its reads belong to the strip.

   It is a reading and nothing more: the tab's actions are the ⋮'s and the
   right-click menu's. */
import * as React from "react"
import type { PreviewCard } from "@base-ui/react/preview-card"

import { AgentIcon, ProjectIcon } from "@/components/entity-icon"
import { ReadingCard, ThreadInfoCard } from "@/components/sidebar/thread-info-card"
import { usePageHeadingFor } from "@/components/workspace/page-panel"
import { PanelIcon } from "@/components/workspace/panel-kinds"
import { useAllProjects } from "@/lib/queries/catalog"
import { useBoardsEnabled, useTasksQuery } from "@/lib/queries/boards"
import { ThreadServerProvider } from "@/lib/server-context"
import { useSessionMeta, useStoreSelect } from "@/lib/store"
import { liveOf, threadStatus } from "@/lib/thread/statuses"
import { usePanelAddress, usePanelStatus, type PanelTone } from "@/lib/workspace/panel-status"
import type { PanelDescriptor, WebDiffSide } from "@/lib/workspace/panels"
import { cn } from "@/lib/utils"

type Rows = [string, React.ReactNode][]

const TONES: Partial<Record<PanelTone, string>> = {
  attention: "text-warning",
  warn: "text-destructive",
}

/** An address or a path, whole over up to three lines: its end is the part that
    tells two of them apart, and the end is what one clipped line loses. */
function Location({ children }: { children: string }) {
  return (
    <span className="line-clamp-3 font-mono text-xs leading-5 break-all whitespace-normal" title={children}>
      {children}
    </span>
  )
}

function sideName(side: WebDiffSide): string {
  if (typeof side === "object") return side.rev.slice(0, 8)
  return side === "head" ? "Last commit" : side === "staged" ? "Staged" : "Working tree"
}

export function TabCard({
  panelId,
  panel,
  title,
  pinned,
  copy,
}: {
  panelId: string
  panel: PanelDescriptor | null
  title: string
  pinned: boolean
  /** Which tab of its thread this is, when several show it; 0 otherwise. */
  copy: number
}) {
  const session = useSessionMeta(panel?.kind === "chat" ? panel.sessionId : "")
  const own: string[] = []
  if (copy > 0) own.push(`${copy} on this thread`)
  if (pinned) own.push("Pinned")
  const tab: Rows = own.length > 0 ? [["Tab", own.join(" · ")]] : []

  if (session)
    return (
      <ThreadServerProvider sessionId={session.id}>
        <ThreadCard sessionId={session.id} extra={tab} />
      </ThreadServerProvider>
    )
  return <PanelCard panelId={panelId} panel={panel} title={title} tab={tab} />
}

function ThreadCard({ sessionId, extra }: { sessionId: string; extra: Rows }) {
  const session = useSessionMeta(sessionId)
  const state = useStoreSelect((s) => {
    const row = s.sessions.find((candidate) => candidate.id === sessionId)
    return row ? threadStatus(row, s.threads[sessionId], liveOf(s.liveStatus, row)) : "idle"
  })
  if (!session) return null
  return <ThreadInfoCard session={session} state={state} trash={!!session.deletedAt} extra={extra} />
}

function PanelCard({
  panelId,
  panel,
  title,
  tab,
}: {
  panelId: string
  panel: PanelDescriptor | null
  title: string
  tab: Rows
}) {
  const status = usePanelStatus(panelId)
  const address = usePanelAddress(panelId)
  const headingFor = usePageHeadingFor()
  const projects = useAllProjects()
  const isTasks = panel?.kind === "tasks"
  const { boards, statuses } = useBoardsEnabled(isTasks)
  const tasks = useTasksQuery(isTasks).data

  const page = panel?.kind === "page" ? panel.path.split(/[?#]/)[0].split("/") : []
  const projectId =
    panel && "projectId" in panel ? panel.projectId : page[1] === "projects" ? page[2] : undefined
  const project = projects.find((candidate) => candidate.id === projectId)
  /* The thread a shell was opened for, or the one a trace is of. */
  const thread = useSessionMeta(
    panel?.kind === "terminal" ? (panel.sessionId ?? "") : page[1] === "t" ? (page[2] ?? "") : ""
  )

  const rows: Rows = []
  if (status) rows.push(["Status", <span key="status" className={cn(TONES[status.tone])}>{status.label}</span>])
  rows.push(...tab)

  if (panel?.kind === "page") {
    const crumb = headingFor(panel.path)?.crumb
    if (crumb) rows.push(["Section", crumb])
  }
  if (panel?.kind === "browser" && address) rows.push(["Address", <Location key="address">{address}</Location>])
  if (panel?.kind === "web") {
    const shown = panel.diff?.path ?? panel.file
    if (shown) rows.push(["File", <Location key="file">{shown}</Location>])
    if (panel.diff) rows.push(["Compares", `${sideName(panel.diff.left)} → ${sideName(panel.diff.right)}`])
    if (panel.tabs && panel.tabs.length > 1) rows.push(["Open files", String(panel.tabs.length)])
  }
  if (panel?.kind === "tasks") {
    const board = boards.find((candidate) => candidate.id === panel.boardId)
    const open = panel.taskId ? tasks?.find((task) => task.id === panel.taskId) : undefined
    if (board) rows.push(["Board", board.name])
    if (open) {
      rows.push(["Task", <span key="task" title={open.title}>{open.title}</span>])
      const column = statuses.find((candidate) => candidate.id === open.statusId)
      if (column) rows.push(["Column", column.name])
    }
    if (board && tasks) {
      const held = tasks.filter((task) => task.boardId === board.id && !task.archived)
      const done = held.filter((task) => task.completedAt !== null).length
      rows.push(["Tasks", held.length === 0 ? "None yet" : `${held.length} · ${done} done`])
    }
  }
  if (thread)
    rows.push([
      "Thread",
      <span key="thread" className="flex items-center gap-1.5">
        <AgentIcon agentId={thread.agentId} className="size-3.5" />
        <span className="min-w-0 truncate">{thread.title}</span>
      </span>,
    ])
  /* A project's own page is already titled with it. */
  if (project && panel?.kind !== "page")
    rows.push([
      "Project",
      <span key="project" className="flex items-center gap-1.5">
        <ProjectIcon project={project} className="size-3.5" />
        <span className="min-w-0 truncate">{project.name}</span>
      </span>,
    ])
  if (project?.cwd) rows.push(["Path", <Location key="path">{project.cwd}</Location>])
  if (panel?.kind === "terminal" && panel.cwd)
    rows.push(["Directory", <Location key="directory">{panel.cwd}</Location>])
  if (panel?.kind === "page") rows.push(["Page", <Location key="page">{panel.path}</Location>])

  return (
    <ReadingCard
      title={
        <span className="flex items-start gap-1.5">
          <PanelIcon panel={panel} className="mt-0.5 size-4" />
          <span className="line-clamp-3 min-w-0 break-words">{title}</span>
        </span>
      }
      rows={rows}
    />
  )
}

/* ── When it opens ── */
const DELAY = 400
/** Moving from one tab to the next shows the next at once, like a toolbar. */
const WARM = 300
let closedAt = 0
let closeOpen: (() => void) | null = null

/**
 * The card's open state. The pointer is the primitive's own hover; what is
 * added is what a tab needs of it: one card for the whole strip, none under a
 * press (which is an activation or the start of a drag) until the pointer has
 * left and come back, and the keyboard's door. Dockview's `role="tab"` element
 * is what takes focus and it is an ancestor of the trigger, so the primitive
 * never hears of it.
 */
export function useTabCard(tab: HTMLElement | null, blocked: boolean) {
  const [open, setOpen] = React.useState(false)
  const pressed = React.useRef(false)

  const show = React.useCallback(() => {
    /* A popped-out tab is in another window, and the card's portal is in this one. */
    if (pressed.current || !tab?.isConnected || tab.ownerDocument !== document) return
    setOpen(true)
  }, [tab])

  React.useEffect(() => {
    if (blocked) setOpen(false)
  }, [blocked])

  React.useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    closeOpen?.()
    closeOpen = close
    return () => {
      if (closeOpen === close) closeOpen = null
      closedAt = Date.now()
    }
  }, [open])

  React.useEffect(() => {
    if (!tab) return
    let timer = 0
    const hide = () => {
      window.clearTimeout(timer)
      setOpen(false)
    }
    const press = () => {
      pressed.current = true
      hide()
    }
    const leave = () => {
      pressed.current = false
    }
    const focus = (event: FocusEvent) => {
      if (event.target !== tab || !tab.matches(":focus-visible")) return
      window.clearTimeout(timer)
      timer = window.setTimeout(show, DELAY)
    }
    tab.addEventListener("pointerdown", press, true)
    tab.addEventListener("pointerleave", leave)
    tab.addEventListener("focusin", focus)
    tab.addEventListener("focusout", hide)
    tab.addEventListener("keydown", hide)
    return () => {
      window.clearTimeout(timer)
      tab.removeEventListener("pointerdown", press, true)
      tab.removeEventListener("pointerleave", leave)
      tab.removeEventListener("focusin", focus)
      tab.removeEventListener("focusout", hide)
      tab.removeEventListener("keydown", hide)
    }
  }, [tab, show])

  const onOpenChange = (next: boolean, details: PreviewCard.Root.ChangeEventDetails) => {
    if (!next) setOpen(false)
    else if (!blocked && details.reason === "trigger-hover") show()
  }
  const onPointerEnter = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse" || blocked) return
    if (closeOpen || Date.now() - closedAt < WARM) show()
  }
  return { open: open && !blocked, onOpenChange, trigger: { delay: DELAY, closeDelay: 120, onPointerEnter } }
}
