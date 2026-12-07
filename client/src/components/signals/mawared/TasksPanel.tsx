import * as React from "react"
import { Link } from "react-router"
import { CheckIcon, ClipboardCheckIcon, Loader2Icon, RefreshCwIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "./ui-compat"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { CodeBlock } from "./CodeEditor"
import { fmtTime } from "./node-meta"
import { useCompleteTask, useWorkflowTasks, useWorkflows } from "./hooks"
import type { TaskRow } from "./workflows-api"
import { cn } from "@/lib/utils"

/** One task: what it asks, its form fields, and a button per outcome. */
function TaskCard({ task, workflowName, now }: { task: TaskRow; workflowName: string | null; now: number }) {
  const complete = useCompleteTask()
  const [values, setValues] = React.useState<Record<string, string>>({})
  const open = task.status === "open"
  const missing = task.fields.filter((f) => f.required && !(values[f.key] ?? "").trim()).map((f) => f.label ?? f.key)
  const overdue = open && task.dueAt !== null && task.dueAt < now
  return (
    <li className="grid gap-3 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{task.kind === "form" ? "Form" : "Approval"}</Badge>
        {!open ? <Badge variant="outline">{task.status === "done" ? `Answered: ${task.outcome}` : task.status}</Badge> : null}
        {overdue ? <Badge variant="destructive">Past due</Badge> : null}
        <span className="ml-auto text-xs text-[var(--wf-ink-3)] tabular-nums">{fmtTime(task.createdAt)}</span>
      </div>
      <div className="grid gap-1">
        <h3 className="text-sm font-semibold leading-snug">{task.title}</h3>
        {task.body ? <p className="text-sm whitespace-pre-wrap text-[var(--wf-ink-2)]">{task.body}</p> : null}
        <p className="text-xs text-[var(--wf-ink-3)]">
          <Link to={`/signals/${task.workflowId}?run=${encodeURIComponent(task.instanceId)}`} className="text-[var(--wf-accent)] hover:underline">
            {workflowName ?? `Workflow #${task.workflowId}`}
          </Link>
          {task.assignee ? ` · for ${task.assignee}` : ""}
          {task.dueAt ? ` · due ${fmtTime(task.dueAt)}` : ""}
        </p>
      </div>
      {task.data !== null && task.data !== undefined ? <CodeBlock value={task.data} /> : null}
      {open && task.fields.length > 0 ? (
        <div className="grid gap-2">
          {task.fields.map((f) => (
            <div key={f.key} className="grid gap-1">
              <Label htmlFor={`task-${task.id}-${f.key}`} className="text-xs">
                {f.label ?? f.key}
                {f.required ? <span className="text-[var(--wf-accent)]"> *</span> : null}
              </Label>
              <Input id={`task-${task.id}-${f.key}`} value={values[f.key] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))} />
            </div>
          ))}
        </div>
      ) : null}
      {open ? (
        <div className="flex flex-wrap items-center gap-2">
          {task.outcomes.map((o, i) => (
            <Button
              key={o}
              size="sm"
              variant={i === 0 ? "default" : "outline"}
              disabled={complete.isPending || missing.length > 0}
              onClick={() => complete.mutate({ taskId: task.id, outcome: o, values: task.fields.length ? values : undefined })}
            >
              {complete.isPending && complete.variables?.outcome === o ? <Loader2Icon className="size-3.5 animate-spin" /> : i === 0 ? <CheckIcon className="size-3.5" /> : null}
              {o}
            </Button>
          ))}
          {missing.length > 0 ? <span className="text-xs text-[var(--wf-ink-3)]">Fill in {missing.join(", ")}</span> : null}
        </div>
      ) : null}
    </li>
  )
}

/** The Workflows page's Tasks tab: approvals and forms runs are waiting on (Ask a person steps, agent tool approvals). */
export function TasksPanel() {
  const [showAll, setShowAll] = React.useState(false)
  const { data, isLoading, isFetching, refetch, error, dataUpdatedAt } = useWorkflowTasks(showAll ? "all" : "open")
  const workflows = useWorkflows()
  const names = React.useMemo(() => new Map((workflows.data?.workflows ?? []).map((w) => [w.id, w.name])), [workflows.data])
  const tasks = data?.tasks ?? []
  return (
    <div className="grid w-full content-start gap-3 p-4 sm:p-6">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-xs text-[var(--wf-ink-3)]">
          Approvals and forms that runs wait on. Answering one moves its run on.
        </p>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Switch checked={showAll} onCheckedChange={setShowAll} aria-label="Show answered tasks" /> Answered too
        </label>
        <Button variant="ghost" size="icon" className="size-7" aria-label="Refresh" title="Refresh" onClick={() => void refetch()} disabled={isFetching}>
          {isFetching ? <Loader2Icon className="size-3.5 animate-spin" /> : <RefreshCwIcon className="size-3.5" />}
        </Button>
      </div>
      {error ? <p className="text-sm text-destructive">{(error as Error).message}</p> : null}
      {isLoading ? (
        <div className="flex h-24 items-center justify-center">
          <Loader2Icon className="size-4 animate-spin text-muted-foreground" />
        </div>
      ) : tasks.length === 0 ? (
        <div className={cn("flex flex-col items-center gap-2 rounded-lg border border-dashed border-[var(--wf-line)] p-8 text-center")}>
          <ClipboardCheckIcon className="size-5 text-muted-foreground" />
          <p className="text-sm font-medium">Nothing to answer</p>
          <p className="max-w-sm text-sm text-muted-foreground">An Ask a person step, or an agent reply set to ask before sensitive tools, puts its question here.</p>
        </div>
      ) : (
        <ol className="grid gap-3">
          {tasks.map((t) => (
            <TaskCard key={t.id} task={t} workflowName={names.get(t.workflowId) ?? null} now={dataUpdatedAt} />
          ))}
        </ol>
      )}
    </div>
  )
}
