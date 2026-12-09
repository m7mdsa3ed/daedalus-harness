/* ── /signals — the surface's front ──
   Seven tabs over one URL (`?tab=`): the signals themselves, their runs, the
   jobs they have scheduled, the asks waiting on a person, the event log, the
   resources and the inbox. Every tab is a route-owned query; the server's
   `signals` invalidate hint refreshes whichever is open, and `notifications`
   the inbox — which is the app's one inbox read for `source=signal`, drawn
   with the bell's own row. */
import * as React from "react"
import { useNavigate, useSearchParams } from "react-router"
import { BellIcon, CheckCheckIcon, CheckIcon, PlusIcon, RadioTowerIcon, Settings2Icon, Trash2Icon, XIcon } from "lucide-react"

import { Empty } from "@/components/empty"
import { ErrorNote } from "@/components/error-note"
import { SurfaceHeader } from "@/components/page-primitives"
import { SettingsList, type ListAction, type ListColumn } from "@/components/settings/list"
import { INSET, Section, StatStrip, StatusBadge, TabBar, type TabItem } from "@/components/settings/primitives"
import type { AppNotification } from "@/lib/notifications-inbox"
import { Button } from "@/components/ui/busy-button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { TitleCell } from "@/components/ui/data-table"
import { ProjectIcon } from "@/components/entity-icon"
import { NOTICE_CARD, NOTICE_LIST, NotificationRow } from "@/components/notifications/items"
import { cn } from "@/lib/utils"
import { NotificationRowsSkeleton } from "@/components/ui/skeletons"
import { useInbox, useMarkNotificationsRead } from "@/lib/queries/surfaces"
import { inlineFromQuery, reportError } from "@/lib/errors"
import { useProjects } from "@/lib/queries/catalog"
import {
  useEventLog,
  usePendingJobs,
  useSignalAsks,
  useSignalResources,
  useSignalRuns,
  useSignals,
  useSignalWrites,
  type SignalAsk,
  type SignalListRow,
  type SignalRunRow,
} from "@/lib/queries/signals"
import { shortAge } from "@/lib/time"
import { toast } from "@/lib/toast"
import { DeleteWorkflowDialog } from "./mawared/DeleteWorkflowDialog"
import { NewSignalDialog } from "./new-dialog"
import { RUN_STATUS, SIGNAL_STATUS, signalPath, signalRunPath, signalSettingsPath, untilLabel, waitLabel } from "./status"

const TABS = ["signals", "runs", "scheduled", "asks", "events", "resources", "inbox"] as const
type Tab = (typeof TABS)[number]
const isTab = (v: string | null): v is Tab => !!v && (TABS as readonly string[]).includes(v)

export function SignalsListPage() {
  const [params, setParams] = useSearchParams()
  const tab: Tab = isTab(params.get("tab")) ? (params.get("tab") as Tab) : "signals"
  const setTab = (next: string) =>
    setParams(
      (prev) => {
        const out = new URLSearchParams(prev)
        if (next === "signals") out.delete("tab")
        else out.set("tab", next)
        return out
      },
      { replace: true }
    )
  const [creating, setCreating] = React.useState(false)
  const asks = useSignalAsks("open")
  const open = asks.data?.asks.length ?? 0
  const inbox = useInbox("signal")
  const unread = inbox.inbox?.unread ?? 0

  const items: TabItem[] = [
    { id: "signals", label: "Signals" },
    { id: "runs", label: "Runs" },
    { id: "scheduled", label: "Scheduled" },
    { id: "asks", label: "Asks", count: open || undefined },
    { id: "events", label: "Event log" },
    { id: "resources", label: "Resources" },
    { id: "inbox", label: "Inbox", count: unread || undefined, dot: unread > 0 },
  ]

  return (
    <>
      <SurfaceHeader
        icon={RadioTowerIcon}
        title="Signals"
        description="Durable flows per subject — a pull request, an issue, a mail thread — started by events, webhooks, schedules or polls, that wait as long as the work takes."
        actions={
          <Button onClick={() => setCreating(true)}>
            <PlusIcon data-icon="inline-start" />
            New signal
          </Button>
        }
      />
      <TabBar label="Signals" items={items} value={tab} onChange={setTab} />
      {tab === "signals" && <SignalsTab onNew={() => setCreating(true)} />}
      {tab === "runs" && <RunsTab />}
      {tab === "scheduled" && <ScheduledTab />}
      {tab === "asks" && <AsksTab />}
      {tab === "events" && <EventsTab />}
      {tab === "resources" && <ResourcesTab />}
      {tab === "inbox" && <InboxTab />}
      <NewSignalDialog open={creating} onOpenChange={setCreating} />
    </>
  )
}

function SignalsTab({ onNew }: { onNew: () => void }) {
  const query = useSignals()
  const rows = query.data?.signals ?? []
  const projects = useProjects()
  const navigate = useNavigate()
  const writes = useSignalWrites()
  const error = inlineFromQuery(query.error, "Couldn't read the signals")
  const live = rows.reduce((n, s) => n + (s.runs.running ?? 0) + (s.runs.waiting ?? 0), 0)
  const failed = rows.reduce((n, s) => n + (s.runs.failed ?? 0), 0)
  const totalRuns = (s: SignalListRow) => Object.values(s.runs).reduce((n, c) => n + (c ?? 0), 0)
  const now = Date.now()

  const setStatus = async (s: SignalListRow, status: "active" | "paused") => {
    try {
      await writes.status.mutateAsync({ id: s.id, status })
    } catch (err) {
      toast.error(reportError(err, "signal status").title)
    }
  }

  const [deleting, setDeleting] = React.useState<SignalListRow | null>(null)

  const columns: ListColumn<SignalListRow>[] = [
    {
      id: "name",
      header: "Signal",
      title: true,
      cell: (s) => <TitleCell title={s.name} subtitle={s.description || s.slug} />,
    },
    {
      id: "project",
      header: "Project",
      secondary: true,
      width: "w-44",
      cell: (s) => {
        const p = projects.find((x) => x.id === s.projectId)
        return (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <ProjectIcon project={p} className="size-3.5 shrink-0" />
            <span className="truncate">{p?.name ?? "Project missing"}</span>
          </span>
        )
      },
    },
    {
      id: "runs",
      header: "Live runs",
      width: "w-24",
      align: "end",
      cell: (s) => <span className="tabular-nums">{(s.runs.running ?? 0) + (s.runs.waiting ?? 0)}</span>,
    },
    {
      id: "total",
      header: "Total runs",
      width: "w-24",
      align: "end",
      cell: (s) => <span className="tabular-nums">{totalRuns(s)}</span>,
    },
    {
      id: "updated",
      header: "Updated",
      width: "w-20",
      align: "end",
      cell: (s) => (
        <span className="text-xs text-muted-foreground" title={new Date(s.updatedAt).toLocaleString()}>
          {shortAge(s.updatedAt, now)}
        </span>
      ),
    },
    {
      id: "status",
      header: "Status",
      width: "w-36",
      align: "end",
      cell: (s) => (
        <span className="inline-flex items-center gap-2" title={SIGNAL_STATUS[s.status].meaning}>
          <StatusBadge tone={SIGNAL_STATUS[s.status].tone}>{SIGNAL_STATUS[s.status].label}</StatusBadge>
          {s.activeVersion !== null && <span className="text-xs text-muted-foreground">v{s.activeVersion}</span>}
        </span>
      ),
    },
    {
      id: "on",
      header: "On",
      width: "w-16",
      align: "end",
      cell: (s) => (
        <span className="inline-flex" onClick={(e) => e.stopPropagation()}>
          <Switch
            checked={s.status === "active" || s.status === "dry_run"}
            disabled={s.activeVersion === null}
            onCheckedChange={(on) => void setStatus(s, on ? "active" : "paused")}
            aria-label={`Turn ${s.name} ${s.status === "active" ? "off" : "on"}`}
          />
        </span>
      ),
    },
  ]

  const actions: ListAction<SignalListRow>[] = [
    { id: "open", label: "Open builder", icon: <RadioTowerIcon />, onClick: (s) => void navigate(signalPath(s.id)) },
    { id: "settings", label: "Settings", icon: <Settings2Icon />, onClick: (s) => void navigate(signalSettingsPath(s.id)) },
    { id: "delete", label: "Delete", icon: <Trash2Icon />, tone: "danger", onClick: (s) => setDeleting(s) },
  ]

  if (error) return <Section><ErrorNote error={error} onRetry={() => void query.refetch()} /></Section>
  if (!query.isPending && rows.length === 0)
    return (
      <Empty
        size="lg"
        icon={RadioTowerIcon}
        action={
          <Button size="sm" onClick={onNew}>
            <PlusIcon data-icon="inline-start" />
            New signal
          </Button>
        }
      >
        No signals yet. Start from a template — PR review, bug triage, inbox reply — or a blank canvas.
      </Empty>
    )
  return (
    <>
      <StatStrip
        stats={[
          { label: "Signals", value: rows.length, loading: query.isPending, hint: `${rows.filter((s) => s.status === "active").length} active` },
          { label: "Live runs", value: live, loading: query.isPending, hint: "running or waiting" },
          { label: "Failed runs", value: failed, loading: query.isPending, tone: failed > 0 ? "warn" : undefined, hint: "kept for review" },
        ]}
      />
      <Section>
        <SettingsList
          columns={columns}
          rows={rows}
          rowId={(s) => s.id}
          loading={query.isPending}
          actions={actions}
          onRowClick={(s) => void navigate(signalPath(s.id))}
          search={{ placeholder: "Filter by name or slug", matches: (s, n) => s.name.toLowerCase().includes(n) || s.slug.includes(n) }}
        />
      </Section>
      <DeleteWorkflowDialog workflow={deleting} onOpenChange={(open) => !open && setDeleting(null)} />
    </>
  )
}

function RunsTab() {
  const [status, setStatus] = React.useState<string>("running,waiting")
  const query = useSignalRuns({ status: status || undefined, limit: 200 })
  const rows = query.data?.runs ?? []
  const navigate = useNavigate()
  const writes = useSignalWrites()
  const now = Date.now()
  const error = inlineFromQuery(query.error, "Couldn't read the runs")

  const columns: ListColumn<SignalRunRow>[] = [
    {
      id: "subject",
      header: "Run",
      title: true,
      cell: (r) => (
        <TitleCell
          title={`${r.subjectType}:${r.subjectId}`}
          subtitle={[r.signalName, r.currentNode, waitLabel(r, now)].filter(Boolean).join(" · ")}
        />
      ),
    },
    {
      id: "status",
      header: "Status",
      width: "w-40",
      cell: (r) => (
        <span className="inline-flex items-center gap-1.5">
          <StatusBadge tone={RUN_STATUS[r.status].tone}>{RUN_STATUS[r.status].label}</StatusBadge>
          {r.dryRun && <StatusBadge tone="info" dot={false}>dry</StatusBadge>}
        </span>
      ),
    },
    { id: "age", header: "Updated", width: "w-20", align: "end", cell: (r) => <span className="text-xs text-muted-foreground">{shortAge(r.updatedAt, now)}</span> },
  ]
  const actions: ListAction<SignalRunRow>[] = [
    {
      id: "cancel",
      label: "Cancel run",
      icon: <XIcon />,
      tone: "danger",
      hidden: (r) => r.status !== "running" && r.status !== "waiting",
      onClick: (r) => void writes.cancelRun.mutateAsync({ runId: r.id }).catch((err) => toast.error(reportError(err, "cancel run").title)),
    },
  ]

  return (
    <Section
      action={
        <div className="flex gap-1">
          {[
            ["running,waiting", "Live"],
            ["failed", "Failed"],
            ["", "All"],
          ].map(([value, label]) => (
            <Button key={label} size="sm" variant={status === value ? "secondary" : "ghost"} onClick={() => setStatus(value!)}>
              {label}
            </Button>
          ))}
        </div>
      }
    >
      {error ? (
        <ErrorNote error={error} onRetry={() => void query.refetch()} />
      ) : (
        <SettingsList
          columns={columns}
          rows={rows}
          rowId={(r) => r.id}
          loading={query.isPending}
          actions={actions}
          onRowClick={(r) => void navigate(signalRunPath(r.signalId, r.id))}
          empty={status ? "No runs in this state." : "No runs yet."}
        />
      )}
    </Section>
  )
}

function ScheduledTab() {
  const query = usePendingJobs()
  const navigate = useNavigate()
  const jobs = query.data?.jobs ?? []
  const now = Date.now()
  const error = inlineFromQuery(query.error, "Couldn't read the schedule")
  if (error) return <Section><ErrorNote error={error} onRetry={() => void query.refetch()} /></Section>
  return (
    <Section hint="Jobs live runs have planned, soonest first. A job is delivered to its run as schedule.due.">
      <SettingsList
        columns={[
          { id: "action", header: "Job", title: true, cell: (j) => <TitleCell title={j.action} subtitle={`${j.signalName ?? j.slug} · ${j.subjectType}:${j.subjectId}`} /> },
          { id: "source", header: "From", width: "w-20", secondary: true, cell: (j) => <span className="text-xs text-muted-foreground">{j.source}</span> },
          { id: "at", header: "Due", width: "w-24", align: "end", cell: (j) => <span title={new Date(j.at).toLocaleString()}>{untilLabel(j.at, now)}</span> },
        ]}
        rows={jobs}
        rowId={(j) => j.id}
        loading={query.isPending}
        onRowClick={(j) => void navigate(signalRunPath(j.signalId, j.instanceId))}
        empty="Nothing scheduled."
      />
    </Section>
  )
}

function AsksTab() {
  const query = useSignalAsks("open")
  const asks = query.data?.asks ?? []
  const error = inlineFromQuery(query.error, "Couldn't read the asks")
  if (error) return <Section><ErrorNote error={error} onRetry={() => void query.refetch()} /></Section>
  if (!query.isPending && asks.length === 0) return <Empty size="lg" icon={CheckIcon}>Nothing is waiting on you.</Empty>
  return (
    <Section hint="Approvals and forms a run is waiting on. Answering continues the run on that outcome.">
      <div className="space-y-3">
        {asks.map((a) => (
          <AskCard key={a.id} ask={a} />
        ))}
      </div>
    </Section>
  )
}

export function AskCard({ ask }: { ask: SignalAsk }) {
  const writes = useSignalWrites()
  const navigate = useNavigate()
  const [values, setValues] = React.useState<Record<string, string>>({})
  const answer = async (outcome: string) => {
    try {
      await writes.answer.mutateAsync({ askId: ask.id, outcome, values: ask.kind === "form" ? values : undefined })
      toast.success(`Answered: ${outcome}`)
    } catch (err) {
      toast.error(reportError(err, "answer ask").title)
    }
  }
  return (
    <div className={`p-4 ${INSET}`}>
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">{ask.title}</div>
          <button type="button" className="text-xs text-muted-foreground hover:underline" onClick={() => void navigate(signalRunPath(ask.signalId, ask.instanceId))}>
            {ask.signalName ?? ask.slug ?? ask.signalId} · {shortAge(ask.createdAt)} ago
          </button>
        </div>
        {ask.assignee && <StatusBadge dot={false}>{ask.assignee}</StatusBadge>}
      </div>
      {ask.body && <p className="mt-2 text-sm whitespace-pre-wrap text-muted-foreground">{ask.body}</p>}
      {ask.kind === "form" && ask.fields.length > 0 && (
        <div className="mt-3 grid gap-2 @panel-sm:grid-cols-2">
          {ask.fields.map((f) => (
            <label key={f.key} className="grid gap-1 text-xs">
              <span>
                {f.label ?? f.key}
                {f.required && " *"}
              </span>
              <Input value={values[f.key] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))} />
            </label>
          ))}
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {ask.outcomes.map((o, i) => (
          <Button key={o} size="sm" variant={i === 0 ? "default" : "outline"} onClick={() => answer(o)}>
            {o}
          </Button>
        ))}
      </div>
    </div>
  )
}

function EventsTab() {
  const [name, setName] = React.useState("")
  const [unmatched, setUnmatched] = React.useState(false)
  const [applied, setApplied] = React.useState("")
  const query = useEventLog({ name: applied || undefined, unmatched })
  const navigate = useNavigate()
  const rows = query.data?.events ?? []
  const runs = query.data?.runs ?? {}
  const error = inlineFromQuery(query.error, "Couldn't read the event log")
  return (
    <Section
      hint="Every event raised — by the harness, a signal, the API or a webhook — and what it reached."
      action={
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            setApplied(name.trim())
          }}
        >
          <Input className="h-8 w-48" placeholder="name, e.g. thread.*" value={name} onChange={(e) => setName(e.target.value)} />
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Switch checked={unmatched} onCheckedChange={setUnmatched} />
            Unmatched
          </label>
        </form>
      }
    >
      {error ? (
        <ErrorNote error={error} onRetry={() => void query.refetch()} />
      ) : (
        <SettingsList
          columns={[
            {
              id: "name",
              header: "Event",
              title: true,
              cell: (e) => (
                <TitleCell
                  title={<span className="font-mono text-xs">{e.name}</span>}
                  subtitle={[e.subjectType && `${e.subjectType}:${e.subjectId}`, e.origin, e.error].filter(Boolean).join(" · ")}
                />
              ),
            },
            {
              id: "reached",
              header: "Reached",
              width: "w-32",
              cell: (e) =>
                e.delivered.length + e.started.length === 0 ? (
                  <span className="text-xs text-muted-foreground">nothing</span>
                ) : (
                  <span className="text-xs">
                    {e.started.length > 0 && `${e.started.length} started `}
                    {e.delivered.length > 0 && `${e.delivered.length} woken`}
                  </span>
                ),
            },
            { id: "at", header: "When", width: "w-16", align: "end", cell: (e) => <span className="text-xs text-muted-foreground">{shortAge(e.at)}</span> },
          ]}
          rows={rows}
          rowId={(e) => String(e.id)}
          loading={query.isPending}
          onRowClick={(e) => {
            const runId = e.started[0] ?? e.delivered[0] ?? e.instanceId
            const run = runId ? runs[runId] : undefined
            if (runId && run) void navigate(signalRunPath(run.signalId, runId))
          }}
          empty="No events yet."
        />
      )}
    </Section>
  )
}

/** Every signal's notices — Notify steps and asks — newest first. Opening one
    goes to its run; "Mark all read" touches this source only. */
/* The list is already one source, so the tabs are what is new, everything,
   and what failed — the one level worth a filter of its own. */
type InboxLevel = "all" | "unread" | "failed"
const INBOX_LEVELS: { id: InboxLevel; label: string; match: (n: AppNotification) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "unread", label: "Unread", match: (n) => !n.read },
  { id: "failed", label: "Failed", match: (n) => n.level === "error" },
]

function InboxTab() {
  const { inbox, isPending, error: readError, refetch } = useInbox("signal")
  const markRead = useMarkNotificationsRead("signal")
  const [level, setLevel] = React.useState<InboxLevel>("all")
  const error = inlineFromQuery(readError, "Couldn't read the signal inbox")
  const items = inbox?.items ?? []
  const active = INBOX_LEVELS.find((l) => l.id === level) ?? INBOX_LEVELS[0]
  const shown = items.filter(active.match)
  const counts = Object.fromEntries(INBOX_LEVELS.map((l) => [l.id, items.filter(l.match).length])) as Record<InboxLevel, number>
  const unread = inbox?.unread ?? 0

  if (!inbox && error) return <Section><ErrorNote error={error} onRetry={refetch} /></Section>
  return (
    <Section
      hint="What Notify steps and asks posted. Warnings and errors from live runs are also pushed to your devices; dry runs never are."
    >
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <TabBar
            label="Filter the signal inbox"
            value={level}
            onChange={(id) => setLevel(id as InboxLevel)}
            items={INBOX_LEVELS.map((l) => ({ id: l.id, label: l.label, count: counts[l.id], dot: l.id === "unread" && counts.unread > 0 }))}
          />
        </div>
        {unread > 0 && (
          <Button variant="ghost" size="sm" className="mb-1 shrink-0 text-muted-foreground" onClick={() => markRead.mutate(undefined)}>
            <CheckCheckIcon data-icon="inline-start" />
            Mark all read
          </Button>
        )}
      </div>
      <div className={cn("mt-3", NOTICE_CARD)}>
        {!inbox && isPending ? (
          <NotificationRowsSkeleton rows={4} detailed />
        ) : shown.length === 0 ? (
          <Empty icon={BellIcon}>
            {items.length === 0 ? "Nothing posted yet. A Notify step or an ask lands here." : "Nothing matches this filter."}
          </Empty>
        ) : (
          <ul className={NOTICE_LIST}>
            {shown.map((n) => (
              <li key={n.id}>
                <NotificationRow notification={n} detailed />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  )
}

function ResourcesTab() {
  const query = useSignalResources()
  const writes = useSignalWrites()
  const rows = query.data?.resources ?? []
  const error = inlineFromQuery(query.error, "Couldn't read the resources")
  const save = async (name: string, capacity: number, paused?: boolean) => {
    try {
      await writes.setResource.mutateAsync({ name, capacity, paused })
    } catch (err) {
      toast.error(reportError(err, "resource").title)
    }
  }
  if (error) return <Section><ErrorNote error={error} onRetry={() => void query.refetch()} /></Section>
  return (
    <Section hint="Shared capacity runs queue on. signal:threads caps live agent threads across every signal.">
      <SettingsList
        columns={[
          { id: "name", header: "Resource", title: true, cell: (r) => <TitleCell title={<span className="font-mono text-xs">{r.name}</span>} subtitle={r.description ?? undefined} /> },
          { id: "use", header: "In use", width: "w-24", align: "end", cell: (r) => <span className="tabular-nums">{r.holders.length}/{r.capacity}</span> },
          { id: "queued", header: "Queued", width: "w-20", align: "end", cell: (r) => <span className="tabular-nums">{r.queued}</span> },
          {
            id: "capacity",
            header: "Capacity",
            width: "w-24",
            align: "end",
            cell: (r) => (
              <span onClick={(e) => e.stopPropagation()}>
                <Input
                  type="number"
                  min={0}
                  className="h-8 w-16 text-right"
                  defaultValue={r.capacity}
                  onBlur={(e) => {
                    const n = Number(e.target.value)
                    if (Number.isInteger(n) && n >= 0 && n !== r.capacity) void save(r.name, n)
                  }}
                />
              </span>
            ),
          },
          {
            id: "on",
            header: "On",
            width: "w-16",
            align: "end",
            cell: (r) => (
              <span onClick={(e) => e.stopPropagation()}>
                <Switch checked={!r.paused} onCheckedChange={(on) => void save(r.name, r.capacity, !on)} aria-label={`Pause ${r.name}`} />
              </span>
            ),
          },
        ]}
        rows={rows}
        rowId={(r) => r.name}
        loading={query.isPending}
        empty="No resources yet; the first Agent turn creates signal:threads."
      />
    </Section>
  )
}
