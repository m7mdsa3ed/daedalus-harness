/* ── The Details reading ──
   The thread's overview, in one column: everything the composer's footer
   reads at a glance, drawn open — the goal, the checklist, what the thread
   changed in the worktree, the agents out working (the Agents panel is a
   section of this now), the context window, the plan it spends — then what it
   runs on and what it has cost.

   Every section is its own component with its own subscription and draws
   nothing when there is nothing to read, so a new thread is a short column and
   a busy one is a long one. Each folds, so a reader keeps the two they watch.
   Source Control (the diff) and Trace stay panels of their own: this is where
   the composer's readings are read in full, and the buttons in it open those. */
import * as React from "react"
import {
  ActivityIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleDashedIcon,
  FileDiffIcon,
  GaugeIcon,
  InboxIcon,
  NetworkIcon,
  PanelRightOpenIcon,
  PlugZapIcon,
  SquareKanbanIcon,
  Target,
  XCircleIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Notice } from "@/components/notice"
import { Prose } from "@/components/prose"
import { CompactChecklist } from "@/components/todo-checklist"
import { ProjectIcon } from "@/components/entity-icon"
import { Ring } from "@/components/composer/indicator"
import { ChangedFileList, DiffCount, useLatestChanges } from "@/components/composer/changes-indicator"
import { ContextReadingBody, useContextPercent, useContextReadable } from "@/components/composer/context-indicator"
import { GoalBody, GoalStatusBadge } from "@/components/composer/goal-indicator"
import { PlanBody, usePlanReading } from "@/components/composer/plan-indicator"
import { RepoRows, ownRepoOf } from "@/components/composer/repo-indicator"
import { useThreadChecklist } from "@/components/composer/todo-indicator"
import { AgentsOverview, activityGroups } from "@/components/thread-view/thread-agents"
import { ThreadInboxBody } from "@/components/thread-view/thread-inbox"
import { Count } from "@/components/settings/primitives"
import { useOpenInspector } from "@/lib/inspector"
import type { Actions } from "@/lib/actions"
import { useAgents, useAllProjects, useProfiles } from "@/lib/queries/catalog"
import { useFeature, useProjectRepos } from "@/lib/queries/surfaces"
import { useThreadInbox } from "@/lib/queries/thread-inbox"
import { boardPath, navigateTo } from "@/lib/router"
import type { SessionMeta } from "@/lib/settings"
import { hasEarlier, requestCount, type ThreadState } from "@/lib/store"
import { formatDuration, formatTokens } from "@/lib/tokens"
import { formatMcpName, loadedTools, parseMcpToolName, type LoadedTool } from "@/lib/tools"
import type { Row } from "@/lib/transcript-rows"
import { cn } from "@/lib/utils"

/** One section of the column: a fold with its mark, its title and a reading at
    the end. Flat and hairline-separated — the panel is the surface. */
function DetailsSection({
  id,
  icon,
  title,
  meta,
  defaultOpen = true,
  children,
}: {
  id: string
  icon: React.ReactNode
  title: React.ReactNode
  /** A count or a figure at the title's end — what a folded section still says. */
  meta?: React.ReactNode
  defaultOpen?: boolean
  children: React.ReactNode
}) {
  return (
    <Collapsible defaultOpen={defaultOpen} data-details-section={id} className="border-b last:border-b-0">
      <CollapsibleTrigger className="group/trigger flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-start text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:bg-muted/50">
        <ChevronRightIcon
          aria-hidden
          className="size-3 shrink-0 transition-transform group-data-[panel-open]/trigger:rotate-90 motion-reduce:transition-none"
        />
        <span className="flex min-w-0 flex-1 items-center gap-2 [&_svg:not([class*='size-'])]:size-3.5">
          {icon}
          <span className="truncate text-foreground">{title}</span>
        </span>
        {meta !== undefined && meta !== null && (
          <span className="flex shrink-0 items-center gap-1.5 font-normal tabular-nums">{meta}</span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="px-3 pb-2">{children}</CollapsibleContent>
    </Collapsible>
  )
}

/** A label and a figure on one line, so a column of them reads like a receipt. */
function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2 border-b py-0.5 last:border-0">
      <dt className="min-w-0 truncate text-xs text-muted-foreground">{label}</dt>
      <dd className="shrink-0 truncate text-xs font-medium tabular-nums text-foreground" title={value}>{value}</dd>
    </div>
  )
}

/** The goal the runtime is driving, with what it offers to do about it. */
function GoalSection({ thread, sessionId, actions }: { thread: ThreadState; sessionId: string; actions?: Actions }) {
  const enabled = useFeature("sessionGoal")
  const [editing, setEditing] = React.useState(false)
  const goal = thread.goal
  if (!enabled || !goal || !actions) return null
  return (
    <DetailsSection
      id="goal"
      icon={<Target aria-hidden />}
      title={editing ? "Replace goal" : "Goal"}
      meta={editing ? undefined : <GoalStatusBadge status={goal.status} />}
    >
      <div className="flex flex-col gap-2">
        <GoalBody thread={thread} sessionId={sessionId} actions={actions} editing={editing} onEditing={setEditing} />
      </div>
    </DetailsSection>
  )
}

/** How far the agent's checklist has got — the board's plan when the thread
    has one, else the transcript's. */
function ChecklistSection({ sessionId }: { sessionId: string }) {
  const checklist = useThreadChecklist(sessionId)
  if (!checklist) return null
  const { todos, total, completed, percent, card, markdown } = checklist
  return (
    <DetailsSection
      id="checklist"
      icon={<Ring percent={percent} className="size-3.5" />}
      title={card ? `Plan · ${card.key}` : "Checklist"}
      meta={`${completed}/${total}`}
    >
      <div className="flex flex-col gap-2">
        {/* The whole list's progress in a line: the meta says 2/5, this is the bar. */}
        <div
          className="h-1 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Checklist progress"
          aria-valuenow={completed}
          aria-valuemin={0}
          aria-valuemax={total}
        >
          <div className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none" style={{ width: `${percent}%` }} />
        </div>
        {card && markdown && (
          <Collapsible className="rounded-lg bg-muted/40 px-2 py-1">
            <CollapsibleTrigger className="group/plan flex w-full items-center gap-1 rounded-sm text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
              <ChevronRightIcon aria-hidden className="size-3 shrink-0 transition-transform group-data-[panel-open]/plan:rotate-90" />
              Plan notes
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-1">
              <div className="max-h-32 overflow-y-auto overscroll-contain">
                <Prose text={markdown} className="text-xs" />
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
        <CompactChecklist items={todos} className="-mx-1.5" />
        {card && (
          <Button
            variant="ghost"
            size="xs"
            className="-mx-1.5 justify-start text-muted-foreground hover:text-foreground"
            onClick={() => navigateTo(boardPath(undefined, card.id))}
            title={`Open ${card.key} on the board`}
          >
            <SquareKanbanIcon aria-hidden data-icon="inline-start" />
            Open on board
          </Button>
        )}
      </div>
    </DetailsSection>
  )
}

/** What the agent posted while it worked, and a box to ask it something. Drawn
    once the thread has the inbox server, or a feed from when it did. */
function InboxSection({ sessionId, meta }: { sessionId: string; meta: SessionMeta }) {
  const inbox = useThreadInbox(sessionId, !meta.draft && !meta.parentSessionId)
  if (!inbox || (!inbox.canAsk && inbox.items.length === 0)) return null
  return (
    <DetailsSection
      id="inbox"
      icon={<InboxIcon aria-hidden />}
      title="Inbox"
      meta={inbox.items.length > 0 ? <Count>{inbox.items.length}</Count> : undefined}
    >
      <ThreadInboxBody key={sessionId} sessionId={sessionId} items={inbox.items} canAsk={inbox.canAsk} />
    </DetailsSection>
  )
}

/** What the thread has done to the worktree: the branch it works on, and the
    files the last turn that wrote anything changed — git's count, not the
    transcript's, so a shell command that edited a file is in it. */
function ChangesSection({ sessionId, meta }: { sessionId: string; meta: SessionMeta }) {
  const changes = useLatestChanges(sessionId)
  const repos = useProjectRepos(meta.projectId).data ?? []
  const openInspector = useOpenInspector()
  const files = changes?.files ?? []
  if (files.length === 0 && repos.length === 0) return null
  const added = files.reduce((n, file) => n + file.additions, 0)
  const removed = files.reduce((n, file) => n + file.deletions, 0)
  const own = ownRepoOf(repos, meta)
  const dirty = repos.reduce((n, repo) => n + (repo.changes?.files ?? 0), 0)
  return (
    <DetailsSection
      id="changes"
      icon={<FileDiffIcon aria-hidden />}
      title="Changes"
      meta={
        files.length > 0 ? (
          <>
            <Count>{files.length}</Count>
            <DiffCount added={added} removed={removed} />
          </>
        ) : dirty > 0 ? (
          <Count>{dirty}</Count>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-2">
        {repos.length > 0 && <RepoRows repos={repos} own={own} quiet />}
        {files.length > 0 ? (
          <div className="flex flex-col gap-1">
            <p className="text-xs text-muted-foreground">Last turn that wrote anything</p>
            <ChangedFileList files={files} className="max-h-56 space-y-0 overflow-y-auto overscroll-contain" />
          </div>
        ) : null}
        {openInspector && meta.projectId && (
          <Button
            variant="ghost"
            size="xs"
            className="-mx-2 justify-start text-muted-foreground hover:text-foreground"
            onClick={() => openInspector("changes")}
          >
            <PanelRightOpenIcon aria-hidden data-icon="inline-start" />
            Open Source Control
          </Button>
        )}
      </div>
    </DetailsSection>
  )
}

/** The subagents and workflow runs, with the layout and filter the Agents panel
    had. Closed by default once nothing is running. */
function AgentsSection({ thread, rows, onJump }: { thread: ThreadState; rows: Row[]; onJump: (id: string) => void }) {
  const groups = React.useMemo(() => activityGroups(rows), [rows])
  if (groups.length === 0) return null
  const running = groups.filter((group) => group.active).length
  return (
    <DetailsSection
      id="agents"
      icon={<NetworkIcon aria-hidden />}
      title={running > 0 ? <span className="harness-shimmer text-primary">{running} running</span> : "Agents"}
      meta={running > 0 ? `${running}/${groups.length}` : groups.length}
      defaultOpen={running > 0}
    >
      <AgentsOverview thread={thread} groups={groups} onJump={onJump} />
    </DetailsSection>
  )
}

/** The window and what the turn cost — the composer's ring, drawn open. */
function ContextSection({ sessionId }: { sessionId: string }) {
  const percent = useContextPercent(sessionId)
  const readable = useContextReadable(sessionId)
  if (!readable) return null
  return (
    <DetailsSection
      id="context"
      icon={<Ring percent={percent ?? 0} className="size-3.5" />}
      title="Context"
      meta={percent === null ? undefined : `${percent}%`}
    >
      <ContextReadingBody sessionId={sessionId} compact />
    </DetailsSection>
  )
}

/** What is left of the plan the thread spends. Asked for once, when this opens. */
function PlanSection({ thread, meta, actions }: { thread: ThreadState; meta: SessionMeta; actions?: Actions }) {
  if (!actions) return null
  return <PlanUsage thread={thread} meta={meta} actions={actions} />
}

function PlanUsage({ thread, meta, actions }: { thread: ThreadState; meta: SessionMeta; actions: Actions }) {
  const { quota, pending, hidden } = usePlanReading({ thread, meta, actions })
  if (hidden) return null
  return (
    <DetailsSection id="plan" icon={<GaugeIcon aria-hidden />} title="Plan usage" meta={quota?.planName ?? undefined} defaultOpen={false}>
      <div className="flex flex-col gap-2">
        <PlanBody quota={quota} pending={pending} />
      </div>
    </DetailsSection>
  )
}

/** The thread's loaded tools: name and server on one line, what the tool does
    under it. */
function LoadedToolRows({ tools }: { tools: LoadedTool[] }) {
  return (
    <ul className="max-h-64 divide-y overflow-y-auto">
      {tools.map((tool) => {
        const mcp = parseMcpToolName(tool.name)
        return (
          <li key={tool.name} className="min-w-0 py-1">
            <div className="flex min-w-0 items-baseline justify-between gap-2">
              <span className="min-w-0 truncate text-sm font-medium" title={tool.name}>
                {mcp?.tool ? formatMcpName(mcp.tool) : tool.name}
              </span>
              {mcp && <Badge variant="outline">{formatMcpName(mcp.server)}</Badge>}
            </div>
            {tool.description && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{tool.description}</p>}
          </li>
        )
      })}
    </ul>
  )
}

/** What the thread is running on, what it has done and when — and, above it,
    every reading the composer carries. The inspector's Details tab and the
    thread dock's Details panel. */
export function DetailsTab({
  thread,
  meta,
  rows,
  sessionId,
  actions,
  onJump,
}: {
  thread: ThreadState
  meta: SessionMeta
  rows: Row[]
  sessionId: string
  /** Goal and plan usage need them; a column without them leaves those out. */
  actions?: Actions
  onJump: (id: string) => void
}) {
  const agents = useAgents()
  const profiles = useProfiles()
  const projects = useAllProjects()
  const groups = React.useMemo(() => activityGroups(rows), [rows])
  const requests = requestCount(thread)
  /* Counted from the rows, so of what is loaded, and said so. */
  const some = hasEarlier(thread) ? "+" : ""
  const turns = thread.turns.length || requests
  const ownItems = thread.items.filter((item) => !item.parentId)
  const loaded = React.useMemo(() => loadedTools(thread.items), [thread.items])
  const tools = ownItems.filter((item) => item.kind === "tool")
  const completedTools = tools.filter((item) => item.status === "completed").length
  const failedTools = tools.filter((item) => item.status === "failed").length
  const subagentUsage = groups.reduce((total, group) => {
    if (group.head.kind === "subagent" && group.head.usage) return total + group.head.usage.totalTokens
    return total
  }, 0)
  const queued = thread.queue.length
  const failedRows = ownItems.filter((item) => item.kind === "error" && !item.severity).length
  const elapsed = Object.values(thread.turnDuration).reduce((sum, value) => sum + value, thread.part?.durationMs ?? 0)
  const toolTime = Object.values(thread.turnToolDuration).reduce((sum, value) => sum + value, thread.part?.toolDurationMs ?? 0)
  const agent = agents.find((item) => item.id === meta.agentId)
  const profile = profiles.find((item) => item.id === meta.profileId)
  const project = projects.find((item) => item.id === meta.projectId)
  const model = profile?.models.find((item) => item.id === meta.model)?.label ?? meta.model
  const active = groups.filter((group) => group.active).length
  const state = thread.paused ? "Paused" : thread.turnActive ? "Working" : meta.lastTurnError ? "Last turn failed" : thread.archived ? "Archived" : "Ready"

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <div className="flex flex-col gap-1 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{meta.title || "New thread"}</h2>
          <Badge
            variant={!thread.turnActive && meta.lastTurnError ? "destructive" : "secondary"}
            className={cn("shrink-0", thread.turnActive && "bg-primary/10 text-primary")}
          >
            {thread.turnActive ? <CircleDashedIcon aria-hidden className="animate-spin" /> : meta.lastTurnError ? <XCircleIcon aria-hidden /> : <CheckCircle2Icon aria-hidden />}
            {state}
          </Badge>
        </div>
        {/* What it runs on, as a line: the model is the long half, so it truncates. */}
        <p className="truncate text-xs text-muted-foreground" title={[agent?.name ?? meta.agentId, profile?.name ?? meta.profileId, meta.model].join(" · ")}>
          {[agent?.name ?? meta.agentId, model, meta.effort && meta.effort[0].toUpperCase() + meta.effort.slice(1)].filter(Boolean).join(" · ")}
        </p>
      </div>

      <GoalSection thread={thread} sessionId={sessionId} actions={actions} />
      <ChecklistSection sessionId={sessionId} />
      <InboxSection sessionId={sessionId} meta={meta} />
      <ChangesSection sessionId={sessionId} meta={meta} />
      <AgentsSection thread={thread} rows={rows} onJump={onJump} />
      <ContextSection sessionId={sessionId} />
      <PlanSection thread={thread} meta={meta} actions={actions} />

      {loaded.length > 0 && (
        <DetailsSection id="loaded-tools" icon={<PlugZapIcon aria-hidden />} title="Loaded tools" meta={<Count>{loaded.length}</Count>} defaultOpen={false}>
          <LoadedToolRows tools={loaded} />
          <p className="mt-1 text-xs text-muted-foreground">Loaded by tool searches in this thread</p>
        </DetailsSection>
      )}

      <DetailsSection id="thread" icon={<ActivityIcon aria-hidden />} title="Thread" meta={project?.name} defaultOpen={false}>
        {project && (
          <div className="mb-2 flex min-w-0 items-center gap-2">
            <ProjectIcon project={project} className="size-6 rounded-inner" />
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{project.name}</p>
              {project.cwd && <p className="truncate font-mono text-xs text-muted-foreground" title={project.cwd}>{project.cwd}</p>}
            </div>
          </div>
        )}
        <dl>
          <Metric label="Profile" value={profile?.name ?? meta.profileId} />
          <Metric label="Turns / requests" value={`${turns} / ${requests}`} />
          <Metric label="Tools done / failed" value={`${completedTools}${some} / ${failedTools}${some}`} />
          <Metric label="Turn / tool time" value={`${elapsed ? formatDuration(elapsed) : "—"} / ${toolTime ? formatDuration(toolTime) : "—"}`} />
          <Metric label="Subagent tokens" value={subagentUsage ? formatTokens(subagentUsage) + some : "—"} />
          {queued > 0 && <Metric label="Queued messages" value={String(queued)} />}
          {failedRows > 0 && <Metric label="Turn errors" value={String(failedRows)} />}
          <Metric label="Created" value={new Date(meta.createdAt).toLocaleDateString()} />
          <Metric label="Last activity" value={new Date(meta.lastActivityAt ?? meta.createdAt).toLocaleString()} />
          {meta.peerCount !== undefined && <Metric label="Connected devices" value={String(meta.peerCount)} />}
        </dl>
        {meta.lastTurnError && (
          <div className="mt-2">
            <Notice tone="error" size="sm" copy={meta.lastTurnError}>
              <span className="line-clamp-3">{meta.lastTurnError}</span>
            </Notice>
          </div>
        )}
      </DetailsSection>
    </div>
  )
}
