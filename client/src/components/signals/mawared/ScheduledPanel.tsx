import * as React from "react"
import { Link } from "react-router"
import { format, formatDistanceToNowStrict, isToday, isTomorrow } from "date-fns"
import { CalendarClockIcon, Loader2Icon, RefreshCwIcon, XIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "./ui-compat"
import { usePendingJobs, useScheduleAction, useWorkflows } from "./hooks"
import type { PendingJobRow } from "./workflows-api"
import { WfSelect } from "./wf-select"
import { cn } from "@/lib/utils"

/** Radix Select forbids an empty item value, so "no filter" is this sentinel. */
const ALL = "all"
const fromSelect = (v: string) => (v === ALL ? "" : v)

const WITHIN: Array<{ value: string; label: string }> = [
  { value: ALL, label: "Any time" },
  { value: "1", label: "Next hour" },
  { value: "24", label: "Next 24 hours" },
  { value: "168", label: "Next 7 days" },
]

const SOURCE_LABEL: Record<PendingJobRow["source"], string> = { workflow: "workflow", agent: "AI agent", user: "person", api: "API" }

function dayLabel(ms: number): string {
  const d = new Date(ms)
  if (isToday(d)) return "Today"
  if (isTomorrow(d)) return "Tomorrow"
  return format(d, "EEEE, MMM d")
}

/** The job's reason or prompt, whichever it carries, for a one-line preview. */
function jobDetail(job: PendingJobRow): string | null {
  const data = job.data && typeof job.data === "object" ? (job.data as Record<string, unknown>) : null
  for (const k of ["reason", "prompt"]) if (typeof data?.[k] === "string" && data[k]) return data[k] as string
  return null
}

function JobRow({ job, now }: { job: PendingJobRow; now: number }) {
  const action = useScheduleAction()
  const overdue = job.at < now
  const detail = jobDetail(job)
  return (
    <li className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-start gap-3 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] px-3 py-2.5">
      <div className="grid">
        <span className="wf-mono text-sm font-semibold tabular-nums">{format(job.at, "HH:mm")}</span>
        <span className={cn("text-[11px]", overdue ? "text-[var(--wf-warn)]" : "text-[var(--wf-ink-3)]")}>
          {overdue ? "due now" : `in ${formatDistanceToNowStrict(job.at)}`}
        </span>
      </div>
      <div className="grid min-w-0 gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate text-[13px] font-medium">{job.action.replace(/_/g, " ")}</span>
          <Badge variant="secondary" className="text-[10.5px] font-normal">
            {SOURCE_LABEL[job.source] ?? job.source}
          </Badge>
          {job.key ? <span className="wf-mono text-[10.5px] text-[var(--wf-ink-3)]">key {job.key}</span> : null}
        </div>
        <Link
          to={`/signals/${job.workflowId}?run=${encodeURIComponent(job.instanceId)}`}
          className="truncate text-xs text-[var(--wf-accent)] hover:underline"
          title="Open the run in the builder"
        >
          {job.workflowName} · <span className="wf-mono">{job.subjectType}:{job.subjectId}</span>
        </Link>
        {detail ? <p className="line-clamp-2 text-xs text-[var(--wf-ink-3)]">{detail}</p> : null}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Cancel job"
        title="Cancel job"
        className="size-7 text-[var(--wf-ink-3)] hover:text-[var(--wf-bad)]"
        disabled={action.isPending}
        onClick={() => action.mutate({ kind: "cancel", instanceId: job.instanceId, jobId: job.id })}
      >
        {action.isPending ? <Loader2Icon className="size-3.5 animate-spin" /> : <XIcon className="size-3.5" />}
      </Button>
    </li>
  )
}

/** The Workflows page's Scheduled tab: every pending job of every active run (follow-ups, retries, reminders), soonest first. */
export function ScheduledPanel() {
  const [workflowId, setWorkflowId] = React.useState("")
  const [action, setAction] = React.useState("")
  const [within, setWithin] = React.useState("")
  const filters = React.useMemo(
    () => ({ workflowId: workflowId || undefined, action: action || undefined, withinHours: within ? Number(within) : undefined }),
    [workflowId, action, within],
  )
  const { data, isLoading, isFetching, refetch, error, dataUpdatedAt } = usePendingJobs(filters)
  const workflows = useWorkflows()
  const jobs = React.useMemo(() => data?.jobs ?? [], [data])
  const actions = React.useMemo(() => [...new Set(jobs.map((j) => j.action))].sort(), [jobs])
  const days = React.useMemo(() => {
    const out: Array<{ label: string; jobs: PendingJobRow[] }> = []
    for (const j of jobs) {
      const label = dayLabel(j.at)
      if (out.at(-1)?.label !== label) out.push({ label, jobs: [] })
      out.at(-1)!.jobs.push(j)
    }
    return out
  }, [jobs])
  const filtered = Boolean(workflowId || action || within)

  return (
    <div className="grid w-full content-start gap-3 p-4 sm:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-48 flex-1 text-xs text-[var(--wf-ink-3)]">
          Follow-ups, retries and reminders runs will act on{jobs.length ? ` · ${jobs.length} pending` : ""}. Times are in your browser's timezone.
        </p>
        <Button variant="ghost" size="icon" className="size-7" aria-label="Refresh" title="Refresh" onClick={() => void refetch()} disabled={isFetching}>
          {isFetching ? <Loader2Icon className="size-3.5 animate-spin" /> : <RefreshCwIcon className="size-3.5" />}
        </Button>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        <WfSelect
          aria-label="Workflow"
          value={workflowId || ALL}
          onChange={(v) => setWorkflowId(fromSelect(v))}
          options={[{ value: ALL, label: "All workflows" }, ...(workflows.data?.workflows ?? []).map((w) => ({ value: String(w.id), label: w.name }))]}
        />
        <WfSelect
          aria-label="Action"
          value={action || ALL}
          onChange={(v) => setAction(fromSelect(v))}
          options={[{ value: ALL, label: "All actions" }, ...[...new Set([...actions, ...(action ? [action] : [])])].map((a) => ({ value: a, label: a }))]}
        />
        <WfSelect aria-label="Due within" value={within || ALL} onChange={(v) => setWithin(fromSelect(v))} options={WITHIN} />
      </div>
      {error ? <p className="text-sm text-destructive">{(error as Error).message}</p> : null}
      {isLoading ? (
        <div className="flex h-24 items-center justify-center">
          <Loader2Icon className="size-4 animate-spin text-muted-foreground" />
        </div>
      ) : jobs.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-[var(--wf-line)] p-8 text-center">
          <CalendarClockIcon className="size-5 text-muted-foreground" />
          <p className="text-sm font-medium">{filtered ? "No pending jobs match these filters" : "Nothing scheduled"}</p>
          <p className="max-w-sm text-sm text-muted-foreground">Follow-ups a conversation plans, and jobs the agent or a person adds, show here until they run or are cancelled.</p>
        </div>
      ) : (
        <div className="grid gap-4">
          {days.map((d) => (
            <section key={d.label} className="grid gap-1.5">
              <h3 className="wf-eyebrow text-[11px]">
                {d.label} · {d.jobs.length}
              </h3>
              <ol className="grid gap-1.5">
                {d.jobs.map((j) => (
                  <JobRow key={j.id} job={j} now={dataUpdatedAt} />
                ))}
              </ol>
            </section>
          ))}
          {jobs.length >= 500 ? <p className="text-center text-[11px] text-muted-foreground">Showing the first 500. Narrow it with the filters.</p> : null}
        </div>
      )}
    </div>
  )
}
