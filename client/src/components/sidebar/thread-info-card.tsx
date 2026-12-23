/* ── The ⋯ menu's reading ── what the row does not say. */
import * as React from "react"
import { DiffCount } from "@/components/composer/changes-indicator"
import { COMPACTION_WARN } from "@/components/composer/context-indicator"
import { AgentIcon, ProjectIcon } from "@/components/entity-icon"
import { Meter } from "@/components/reading-kit"
import { activityAt, type SessionMeta } from "@/lib/settings"
import { formatTokens } from "@/lib/tokens"
import { useGitSummary } from "@/lib/queries/git-summary"
import { useThreadPlan } from "@/lib/queries/plan"
import { useAgents, useProfiles, useAllProjects } from "@/lib/queries/catalog"
import { useStoreSelect } from "@/lib/store"
import { useConnectedServers, useServer } from "@/lib/server-context"
import { TagChip, effectiveTags, useThreadTags } from "@/lib/thread-tags"
import { cn } from "@/lib/utils"
import type { ThreadStatus } from "./thread-row"

/** The reading's one shape: a title over a two-column list of label → value.
    Shared with the folder's hover card (`groups.tsx`) and the dock tab's
    (`workspace/tab-card.tsx`), so a thread, a project and an open panel are
    read the same way wherever one is pointed at. */
export function ReadingCard({ title, rows }: { title: React.ReactNode; rows: [string, React.ReactNode][] }) {
  return (
    <div className="flex flex-col gap-2 text-left text-sm">
      <p className="text-sm font-medium leading-snug">{title}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {rows.map(([label, value]) => (
          <React.Fragment key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 truncate">{value}</dd>
          </React.Fragment>
        ))}
      </dl>
    </div>
  )
}

/** One timestamp, in the shape both cards print it: short month, day, hour and
    minute, in the reader's own locale. Shared so a thread's "Last active" and
    a folder's cannot be written two ways. */
export function readingStamp(ts: number) {
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

/** What the row does not say: the thread's status, who runs it and where,
    how far it has got, and when it began. It is the row's hover card, its dock
    tab's, and the ⋯ menu's header — the actions are the menu's, never the hover
    card's. Mounted only while open, so its reads cost a closed list nothing. */
export function ThreadInfoCard({
  session,
  state,
  trash,
  extra,
}: {
  session: SessionMeta
  state: ThreadStatus
  trash: boolean
  /** Facts about where the card was opened from, after the status: a dock
      tab's pin and copy number. */
  extra?: [string, React.ReactNode][]
}) {
  /* Three catalog reads. This card is rendered per row of the sidebar; the
     catalog lives in the query cache, so only a refresh of one of these three
     re-renders it — never a token from some other open thread. */
  const vocabulary = useThreadTags()
  const project = useAllProjects().find((p) => p.id === session.projectId)
  const profile = useProfiles().find((p) => p.id === session.profileId)?.name
  const agent = useAgents().find((a) => a.id === session.agentId)?.name ?? session.agentId
  /* Named only when several are connected — with one there is nothing to
     tell apart. */
  const servers = useConnectedServers()
  const own = useServer()
  const server = servers.length > 1 ? own : null
  const serverStatus = useStoreSelect((s) => (server ? s.servers[server.id] : undefined))
  /* The parent's title, not the row: a string compares by value, so this stays
     quiet through the parent thread's own stream. */
  const parentTitle = useStoreSelect((s) =>
    session.parentSessionId
      ? s.sessions.find((row) => row.id === session.parentSessionId)?.title
      : undefined
  )
  const asideOfTitle = useStoreSelect((s) =>
    session.asideQuote && session.forkedFromSessionId
      ? s.sessions.find((row) => row.id === session.forkedFromSessionId)?.title
      : undefined
  )
  /* One reading, in the order it matters. The connection states are new here:
     a thread that had lost its socket used to say "Idle" in this card, which is
     the reading the card exists to prevent — and so is the failed turn, which
     was only ever visible by opening the transcript and scrolling to the end. */
  const status = trash
    ? "In Trash"
    : state === "waiting"
      ? "Needs you"
      : state === "running"
        ? "Running"
        : state === "reconnecting"
          ? "Reconnecting"
          : state === "offline"
            ? "Waiting for the server"
            : state === "failed"
              ? "Last turn failed"
              : state === "connecting"
                ? "Opening"
                : state === "gone"
                  ? "Deleted"
                  : state === "stopped" || session.exited
                    ? "Stopped"
                    : session.draft
                      ? "Not started"
                      : "Idle"
  /* A draft has no row on the server and a trashed thread no work to report. */
  const started = !trash && !session.draft
  const git = useGitSummary(session.id, started)
  const { plan } = useThreadPlan(session.id, started)
  const doing = plan?.todos.find((todo) => todo.status === "in_progress")?.text
  const context = started && session.context && session.context.size > 0 ? session.context : null
  const percent = context ? Math.min(100, Math.round((context.used / context.size) * 100)) : 0
  const rows: [string, React.ReactNode][] = [
    [
      "Status",
      /* The row's own colours for the two readings that want somebody. */
      <span
        key="status"
        className={cn(
          !trash && state === "waiting" && "text-warning",
          !trash && state === "failed" && "text-destructive"
        )}
      >
        {status}
      </span>,
    ],
    ...(extra ?? []),
    [
      "Agent",
      <span key="agent" className="flex items-center gap-1.5">
        <AgentIcon agentId={session.agentId} className="size-3.5" />
        {agent}
      </span>,
    ],
    ["Profile", profile ?? "—"],
    ["Model", [session.model, session.effort].filter(Boolean).join(" · ") || "Agent's own"],
    [
      "Project",
      <span key="project" className="flex items-center gap-1.5">
        {project && <ProjectIcon project={project} className="size-3.5" />}
        {project?.name ?? "Other"}
      </span>,
    ],
  ]
  if (server) rows.push(["Server", serverStatus === "offline" ? `${server.name} · offline` : server.name])
  /* The path is what tells two projects of one name apart, and it is the thing
     a person copies out of here — the name alone is the least useful half. */
  if (project?.cwd)
    rows.push([
      "Path",
      <span key="path" className="font-mono text-xs" title={project.cwd}>
        {project.cwd}
      </span>,
    ])
  if (git?.branch)
    rows.push([
      "Branch",
      <span key="branch" className="flex items-center gap-1.5" title={git.branch}>
        <span className="min-w-0 truncate font-mono text-xs">{git.branch}</span>
        {git.files > 0 && <DiffCount added={git.additions} removed={git.deletions} />}
      </span>,
    ])
  if (plan && plan.progress.total > 0)
    rows.push([
      "Todos",
      <span key="todos" title={doing}>
        <span className="tabular-nums">
          {plan.progress.done} of {plan.progress.total}
        </span>
        {doing && <span className="text-muted-foreground"> · {doing}</span>}
      </span>,
    ])
  if (context)
    rows.push([
      "Context",
      <span key="context" className="flex flex-col gap-1">
        <span className="truncate tabular-nums">
          {percent}%
          <span className="text-muted-foreground">
            {" "}
            · {formatTokens(context.used)} of {formatTokens(context.size)}
          </span>
        </span>
        <Meter value={context.used} max={context.size} tone={percent >= COMPACTION_WARN ? "warn" : undefined} />
      </span>,
    ])
  rows.push(["Started", readingStamp(session.createdAt)])
  /* The list orders by activity now, so the card says what the position means
     — and only when it differs from the start, since a thread with one turn in
     it would otherwise print the same timestamp twice. */
  if (activityAt(session) - session.createdAt > 60_000)
    rows.push(["Last active", readingStamp(activityAt(session))])
  /* Why it failed, in the card rather than on the row: the row has space for a
     mark, and the card is where a reading is explained. One clipped line like
     every other value here — the failure itself, with its detail and a Retry,
     is a row in the transcript. */
  if (!trash && session.lastTurnError)
    rows.push([
      "Failure",
      <span key="failure" className="text-destructive" title={session.lastTurnError}>
        {session.lastTurnError}
      </span>,
    ])
  if (session.parentSessionId) rows.push(["Step of", parentTitle ?? "a workflow"])
  if (session.asideQuote) {
    rows.push(["Aside of", asideOfTitle ?? "a thread no longer held"])
    rows.push(["On", <span key="on" title={session.asideQuote}>“{session.asideQuote}”</span>])
  }
  if (trash && session.deletedAt) rows.push(["Deleted", readingStamp(session.deletedAt)])
  /* Every tag the thread carries, derived ones included — the row itself
     draws at most one, and this card is where the rest (and what each
     means, on the chip's tooltip) live. */
  const tags = effectiveTags(session, vocabulary)
  if (tags.length > 0)
    rows.push([
      "Tags",
      <span key="tags" className="flex flex-wrap gap-1">
        {tags.map((tag) => (
          <TagChip key={tag.id} tag={tag} />
        ))}
      </span>,
    ])
  return <ReadingCard title={session.title} rows={rows} />
}
