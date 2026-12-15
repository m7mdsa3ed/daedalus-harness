import * as React from "react"
import { useRowState } from "@/lib/row-open"
import type * as acp from "@daedalus/acp"
import {
  BotIcon,
  BracesIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  BellRingIcon,
  GanttChartIcon,
  KanbanIcon,
  ListIcon,
  ListTreeIcon,
  NetworkIcon,
  LoaderCircleIcon,
  PauseIcon,
  PlayIcon,
  ArrowDownIcon,
  RotateCwIcon,
  ScrollTextIcon,
  ShieldQuestionIcon,
  WorkflowIcon,
  MoonIcon,
  XIcon,
} from "lucide-react"
/* The workflow/subagent *run* surfaces — a run in the transcript, and the
   list of its steps underneath it.

   **A run is a capsule, and its steps are rows.** The capsule is the run's own
   object (the T1 prototype's `.cap-run`, index.css "A workflow run, and a
   worker, are capsules too") — one line folded: name, state, its shape as a
   segment per step, readings; opened, a board of its phases, each segment
   flying to the tile it is — because a run is the one thing in a
   transcript with a *shape* (phases, parallel steps, how far along), and one
   quiet line could only state that as a fraction. Its steps are still the
   transcript's own subagent rows, injected as `stepRow`, so reading a step
   inside a run is reading the same row it would be on its own; and it still
   opens in place, never into a dialog that takes the transcript away.

   The import runs one way: thread-items renders `WorkflowRun` /
   `SubagentBatchRun` from here, so nothing in this file may import
   thread-items back (the same rule that keeps `tool-parts.tsx` under
   tool-views and thread-items rather than either importing the other). Hence
   `stepRow`: the step row is `SubagentStep`, which is in the mutually
   recursive cluster over there and reaches this file as a prop. The helpers
   both files read (`collectTools`, `useStepThread`, `subagentHasBody`,
   `stepUsage`, `stepNameOf`) are declared *here* and imported by thread-items,
   because the one-way edge already points this way. */
import { AnimatePresence, m, useReducedMotion } from "motion/react"
import { DISCLOSE_EXIT, finishedOpening, foldTiming, formatElapsed, StepMeta, useElapsed } from "@/components/step-row"
import { land, pulse, takeoff, useMarkMorph } from "@/lib/morph"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { TokenSummary } from "@/components/token-usage"
import { extractSubagent, readableStep, toolHeading, toolOutputText } from "@/lib/tools"
import type { Row, SubagentBatch, SubagentGroup, WorkflowGroup } from "@/lib/transcript-rows"
import { formatTokens, sumUsage } from "@/lib/tokens"
import { cn } from "@/lib/utils"
import { useLayoutOptionsContext } from "@/lib/layout-options"
import { useStoreSelect, type SubagentItem, type ToolItem } from "@/lib/store"
import { reportError } from "@/lib/errors"
import { useServer } from "@/lib/server-context"
import { api } from "@/lib/settings"
import { isTerminalRun, useWorkflowRun, type WorkflowRunView } from "@/lib/queries/workflows"
import { BudgetMeters } from "@/components/workflow/budget-meters"
import { GatePanel } from "@/components/workflow/gate-panel"
import { hasStateOrArtifacts, RunLogs, RunStatePanel } from "@/components/workflow/run-state-panel"
import {
  EXTRA_BADGE,
  EXTRA_LABEL,
  RUN_BADGE,
  headlineState,
  isExtraState,
  restStepFor,
  waitingGates,
  type ExtraStepState,
} from "@/components/workflow/step-status"

const WorkflowGraph = React.lazy(() =>
  import("@/components/workflow-graph").then((module) => ({ default: module.WorkflowGraph }))
)

/** How a run draws one of its steps: `SubagentStep` from thread-items, which
    is the same row the step would draw as on its own. A component prop
    because it recurses into `RowView` and must stay over there (see the
    header comment). */
export type StepRowComponent = React.ComponentType<{
  group: SubagentGroup
  showTimestamps?: boolean
  /** `body`: the step's turn parts without its header row. */
  variant?: "row" | "body"
}>

/** Every tool step a subagent ran, out of its rows — for the count on the
    step's header line. Its own subagents' steps count too: they are its work. */
export function collectTools(rows: Row[]): ToolItem[] {
  const out: ToolItem[] = []
  for (const row of rows) {
    if (row.kind === "tool") out.push(row)
    /* A run holds calls, the odd interior setting change and — only when the
       reader asked for it — one-line thoughts; they are not steps the count
       line means. */
    else if (row.kind === "run")
      out.push(...row.items.filter((item): item is ToolItem => item.kind === "tool"))
    else if (row.kind === "tool-group") out.push(...collectTools(row.children))
    else if (row.kind === "subagent-group") {
      if (row.head.kind === "tool") out.push(row.head)
      out.push(...collectTools(row.children))
    } else if (row.kind === "workflow-group" || row.kind === "subagent-batch")
      out.push(...collectTools(row.steps))
    else if (row.kind === "work-fold") out.push(...collectTools(row.rows))
    else if (row.kind === "script") out.push(row.head, ...collectTools(row.children))
  }
  return out
}

/* A harness workflow step is a real thread of ours: the RFD head's `sessionId`
   is then a session in the store, and the rail is a mirror of a transcript
   that can be opened whole. A Codex child's id never is. */
export function useStepThread(group: SubagentGroup): string | null {
  const head = group.head
  const candidate = head.kind === "subagent" ? head.sessionId : null
  /* A boolean, not the row and not the list: this is asked once per subagent
     group inside a live transcript, and `sessions` is replaced by every list
     refresh — the answer to "is this id ours" is not. */
  const known = useStoreSelect((state) =>
    candidate === null ? false : state.sessions.some((s) => s.id === candidate)
  )
  return known ? candidate : null
}

/** Whether the step's body (`SubagentBody` in thread-items) would draw
    anything — the caller has to know before it renders, because a row with no
    body must not offer a disclosure. */
export function subagentHasBody(group: SubagentGroup, stepThread: string | null): boolean {
  const previews =
    group.head.kind === "subagent" &&
    Boolean(sessionBriefOf(group) || group.head.report || group.head.activity || group.head.transcript)
  return (
    group.head.kind === "tool" ||
    group.children.length > 0 ||
    group.active ||
    stepThread !== null ||
    previews
  )
}

/** A session head's brief. A runtime that announces its child as an RFD
    session withholds the launch call (our `task`, Claude Code's and Codex's
    native children), so the spawn's `task` is the only record of what it was
    asked — unless a launch is here to say it, or `task` is just the name again
    (OpenCode titles both with the child's title). */
export function sessionBriefOf(group: SubagentGroup): string | undefined {
  const head = group.head
  if (head.kind !== "subagent") return undefined
  if (head.prompt) return head.prompt
  if (group.launch && extractSubagent(group.launch)?.prompt) return undefined
  const task = head.task?.trim()
  return task && task !== head.name.trim() ? task : undefined
}

/** What a step spent, when its runtime reported it. Task-child usage is
    attribution only: those tokens remain included in the parent's turn total. */
export function stepUsage(group: SubagentGroup): acp.Usage | undefined {
  return group.head.kind === "subagent" ? group.head.usage : undefined
}

/** A step's figure for a one-line label — `12.4k tokens`, or nothing when its
    runtime reported none or the reader hid tokens. */
function stepTokensLabel(group: SubagentGroup | null, showTokens: boolean): string | null {
  const total = showTokens && group ? stepUsage(group)?.totalTokens : undefined
  return total ? `${formatTokens(total)} tokens` : null
}

/** What a *running* step is doing right now: the newest call still open, else
    the newest call at all. A step's own summary counts are the right answer
    for one that has finished and the wrong one while it works — "reading 2
    files" is what it did a minute ago. */
export function currentActivity(group: SubagentGroup): string | undefined {
  /* A step whose runtime previews its activity rather than streaming its calls
     (a native workflow's agent) has no rows to read — it says so directly. */
  if (group.head.kind === "subagent" && group.head.activity) return group.head.activity
  const tools = collectTools(group.children)
  if (!tools.length) return undefined
  const open = [...tools].reverse().find((t) => t.status !== "completed" && t.status !== "failed")
  return toolHeading(open ?? tools[tools.length - 1]).title
}

/** A running step's latest calls, oldest first — the flowchart's live lines. */
function recentActivity(group: SubagentGroup, limit = 3): string[] {
  if (group.head.kind === "subagent" && group.head.activity) return [group.head.activity]
  return collectTools(group.children)
    .slice(-limit)
    .map((tool) => toolHeading(tool).title)
}

/** What a settled step came back with: the runtime's report, else the
    launch call's result, else — an RFD child, whose prose IS its report — the
    last thing it said. A JSON report becomes a human summary for the compact
    board/flowchart preview; the opened step still shows the complete result. */
export function stepResultOf(group: SubagentGroup): string | undefined {
  const tool = group.head.kind === "tool" ? group.head : (group.launch ?? null)
  const report =
    (group.head.kind === "subagent" ? group.head.report : undefined) ||
    (tool ? (extractSubagent(tool)?.result ?? toolOutputText(tool, 2_000).text) : undefined) ||
    lastProse(group.children)
  if (!report?.trim()) return undefined
  return summarizeStepResult(report)
}

function summarizeStepResult(report: string): string {
  const trimmed = report.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)?.[1]
  const source = (fenced ?? trimmed).trim()
  if (!source.startsWith("{") && !source.startsWith("[")) return trimmed.replace(/\s+/g, " ")
  try {
    const value: unknown = JSON.parse(source)
    if (Array.isArray(value)) return `${value.length} ${value.length === 1 ? "result" : "results"}`
    if (!value || typeof value !== "object") return trimmed.replace(/\s+/g, " ")
    const record = value as Record<string, unknown>
    if (Array.isArray(record.findings)) {
      const count = record.findings.length
      const status = [record.status, record.verdict].find((field) => typeof field === "string")
      return `${count} ${count === 1 ? "finding" : "findings"}${status ? ` · ${status}` : ""}`
    }
    const summary = [record.summary, record.overview, record.message].find(
      (field) => typeof field === "string" && field.trim()
    )
    if (typeof summary === "string") return summary.trim().replace(/\s+/g, " ")
    const count = Object.keys(record).length
    return `${count} ${count === 1 ? "result field" : "result fields"}`
  } catch {
    return trimmed.replace(/\s+/g, " ")
  }
}

function lastProse(rows: Row[]): string | undefined {
  /* Prose is never inside a run: it ends one, and stands after it (`RunItem` is
     a call or a setting change, nothing else). So the newest thing the worker
     said is the newest `agent` row on the rail, whichever folds sit beside it. */
  for (const row of [...rows].reverse()) {
    if (row.kind === "agent") return row.text
  }
  return undefined
}

/** A step's state as one word, from either kind of head. A step the runner has
    not spawned yet has no group at all — see `StepCard`. */
export function stepStateOf(
  group: SubagentGroup
): "running" | "completed" | "failed" | "cancelled" | "disconnected" {
  const head = group.head
  if (group.active) return "running"
  if (head.kind === "subagent") return head.state === "running" ? "running" : head.state
  return head.status === "failed" ? "failed" : head.status === "completed" ? "completed" : "running"
}

/** The name a step reads by: the definition's (`workflow.step`), not the
    agent's title for the thread — a table of steps should read as the workflow
    the user wrote. A launch call has no definition behind it, so it reads by
    the brief the agent gave that worker (`description`) and not by
    `toolHeading`'s title, which is the word "Task" for every one of them — a
    list of three identical rows names nothing. Exported because the step row
    itself (`SubagentStep`) reads by the same rule, in or out of a run. */
export function stepNameOf(group: SubagentGroup, fallback?: string): string {
  const head = group.head
  const info = head.kind === "subagent" ? head.workflow : undefined
  const own =
    head.kind === "subagent"
      ? head.name || head.task
      : (extractSubagent(head)?.description ?? toolHeading(head).title)
  return info?.title || (info?.step ? readableStep(info.step) : "") || own || (fallback ?? "")
}

/** The last moment anything happened under a run, for the duration of one that
    has finished: an item carries the time it arrived, and nothing records when
    a step *ended* — the store has no such field, and inventing one would mean
    the reducer marking steps done, which it never does. */
export function lastActivityAt(rows: Row[]): number {
  let last = 0
  for (const row of rows) {
    if (row.kind === "run") for (const item of row.items) last = Math.max(last, item.at ?? 0)
    else if (row.kind === "tool-group")
      for (const item of row.items) last = Math.max(last, item.at ?? 0)
    else if (row.kind === "subagent-group")
      last = Math.max(last, row.head.at ?? 0, lastActivityAt(row.children))
    else if (row.kind === "workflow-group" || row.kind === "subagent-batch")
      last = Math.max(last, lastActivityAt(row.steps))
    else if (row.kind === "script") last = Math.max(last, row.head.at ?? 0, lastActivityAt(row.children))
    // Not every item kind is stamped (a plan has no arrival time of its own).
    else if ("at" in row) last = Math.max(last, row.at ?? 0)
  }
  return last
}

/** One phase's steps, in definition order: the group the runner spawned for
    each, or null while it is still ahead of the run. */
export interface PhaseView {
  /** Null for a definition written as a flat step list — one unnamed phase. */
  name: string | null
  /** `name` is what is drawn; `slug` is what the journal knows the step by. */
  steps: { name: string; slug?: string; group: SubagentGroup | null; extra?: ExtraStepState }[]
  /** A live harness workflow's pause/resume, on the first phase of its run —
      set by `agentOutline` only: a run card carries it in its own header. */
  hold?: RunHold
}

interface RunHold {
  sessionId: string
  runId: string
  paused: boolean
}

/** Whether a run can be held, and where its toggle posts. The hold is stamped
    on every step of the run (see the reducer), so any head says it; the thread
    the run belongs to rides the same stamp. Offered only while the run is live
    — a settled run has nothing to hold — and still while held, since a held
    run has no active step to read liveness from. */
function holdOf(group: WorkflowGroup): RunHold | undefined {
  const heads = group.steps.map((s) => (s.head.kind === "subagent" ? s.head : null))
  const info = heads.find((h) => h?.workflow)?.workflow
  const paused = heads.some((h) => h?.workflow?.paused)
  const live =
    paused ||
    group.steps.some((s) => stepStateOf(s) === "running") ||
    (info?.total !== undefined && group.steps.length < info.total)
  if (!live || !info?.sessionId) return undefined
  return { sessionId: info.sessionId, runId: group.id.slice("workflow:".length), paused }
}

const PhaseHold = ({ phase }: { phase: PhaseView }) => (phase.hold ? <WorkflowHold {...phase.hold} /> : null)

/**
 * The run as phases of steps: the definition's outline (`group.plan`, stamped
 * on every spawn) filled in with the steps that have started.
 *
 * Without a plan — an older server, or a journal written before phases existed
 * — the arrived steps are the outline, in definition order, as one unnamed
 * phase.
 */
/** What a step spawned under a definition is drawn as, and the slug it is joined by. */
const namedStep = (info: { title?: string; step: string } | undefined) => ({
  name: info?.title ?? (info?.step ? readableStep(info.step) : ""),
  slug: info?.step,
})

export function phasesOf(group: Pick<WorkflowGroup, "steps" | "plan">): PhaseView[] {
  const infoOf = (step: SubagentGroup) => (step.head.kind === "subagent" ? step.head.workflow : undefined)
  const byName = new Map<string, SubagentGroup>()
  for (const step of group.steps) {
    const name = infoOf(step)?.step
    if (name && !byName.has(name)) byName.set(name, step)
  }
  if (!group.plan) {
    /* Definition order when the server said it (`workflow.index`); the sort is
       stable, so steps without one keep arrival order — the runner's schedule. */
    const steps = [...group.steps].sort(
      (a, b) => (infoOf(a)?.index ?? Number.MAX_SAFE_INTEGER) - (infoOf(b)?.index ?? Number.MAX_SAFE_INTEGER)
    )
    return [{ name: null, steps: steps.map((s) => ({ ...namedStep(infoOf(s)), group: s })) }]
  }
  const named = new Set(group.plan.flatMap((phase) => phase.steps))
  /* The plan names steps by slug, which is what joins them to their spawns; a
     step that has not spawned yet reads by the newest title map the run sent. */
  const titles = group.steps.reduce<Record<string, string>>((all, step) => ({ ...all, ...infoOf(step)?.titles }), {})
  const phases: PhaseView[] = group.plan.map((phase) => ({
    name: phase.name,
    steps: phase.steps.map((name) => ({ name: titles[name] ?? readableStep(name), slug: name, group: byName.get(name) ?? null })),
  }))
  // A step the outline does not name cannot be placed, and must not vanish.
  const strays = group.steps.filter((s) => !named.has(infoOf(s)?.step ?? ""))
  if (strays.length) {
    phases[phases.length - 1].steps.push(...strays.map((s) => ({ ...namedStep(infoOf(s)), group: s })))
  }
  return phases
}

const STATE_ICON = {
  completed: [CheckIcon, "text-success"],
  running: [LoaderCircleIcon, "text-primary"],
  failed: [XIcon, "text-destructive"],
  cancelled: [CircleSlashIcon, "text-muted-foreground"],
  disconnected: [CircleSlashIcon, "text-muted-foreground"],
  pending: [CircleDashedIcon, "text-muted-foreground"],
  retrying: [RotateCwIcon, "text-warning"],
  awaiting_approval: [ShieldQuestionIcon, "text-warning"],
  sleeping: [MoonIcon, "text-primary"],
  waiting_signal: [BellRingIcon, "text-primary"],
} as const

/** A step's state mark. Work in flight is a live node (a dot with an arc
    orbiting it, `.harness-step-live`) rather than a spinning glyph, so the
    current step reads the same on the board, the list and the strip. */
function StateMark({ state, className }: { state: StepState; className?: string }) {
  const [Icon, tone] = STATE_ICON[state]
  if (state === "running" || state === "retrying")
    return <span aria-hidden className={cn("harness-step-live size-3 shrink-0", tone, className)} />
  return <Icon aria-hidden className={cn("size-3 shrink-0", tone, className)} />
}

/**
 * One step on the board: its state, its name, and one quiet line under it —
 * what it is on while it runs, how long it took once it has finished. A step
 * the runner has not spawned yet is drawn too (dashed, not clickable), so the
 * board shows the run's whole shape from the first step and does not *change*
 * shape as the run advances, which is what makes a reader lose their place.
 */
function StepCard({
  name,
  group,
  extra,
  selected,
  onPick,
  markKey,
}: {
  /** The step's name on the run's closed face: the segment that stands for it
      there flies to this tile when the run opens (`stepMarkKey`). */
  markKey?: string
  name: string
  group: SubagentGroup | null
  /** What the run's journal says this step is on, beyond what its thread does. */
  extra?: ExtraStepState
  selected: boolean
  onPick: (id: string) => void
}) {
  const state: StepState = extra ?? (group ? stepStateOf(group) : "pending")
  const startedAt = group?.head.startedAt ?? 0
  const live = useElapsed(startedAt, (state === "running" || state === "retrying") && startedAt > 0)
  const end = group ? lastActivityAt(group.children) : 0
  const ms = state === "running" ? live : end > startedAt && startedAt > 0 ? end - startedAt : null
  const tokens = stepTokensLabel(group, useLayoutOptionsContext().showTokens)
  const meta = [tokens, ms !== null && ms >= 1000 ? formatElapsed(ms) : null].filter(Boolean).join(" · ")
  const detail = isExtraState(state)
    ? EXTRA_LABEL[state].toLowerCase()
    : group
      ? state === "running"
        ? currentActivity(group)
        : state === "completed" || state === "failed"
          ? stepResultOf(group)
          : undefined
      : "waiting"
  const label = name || (group ? stepNameOf(group) : "")
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <StateMark state={state} />
        <span title={label} className="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>
      </span>
      {/* The figures share the quiet line, not the name's: in a phase's column
          a tile is nine rem wide, and a clock beside the name left it a word. */}
      {(detail || meta) && (
        <span className="flex min-w-0 items-baseline gap-2 ps-5 text-xs text-muted-foreground">
          <span className={cn("min-w-0 flex-1 truncate", state === "running" && "harness-shimmer")}>{detail}</span>
          {meta && <span className="shrink-0 tabular-nums">{meta}</span>}
        </span>
      )}
    </>
  )
  if (!group)
    return (
      <div data-step-mark={markKey} className="rounded-xl border border-dashed p-2 text-muted-foreground">
        <span className="sr-only">pending: </span>
        {body}
      </div>
    )
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-step-mark={markKey}
      onClick={() => onPick(group.id)}
      className={cn(
        "relative block w-full min-w-0 overflow-hidden rounded-xl border bg-card p-2 text-start transition-colors outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50",
        selected ? "border-primary" : "",
        state === "failed" && !selected && "border-destructive/30 bg-destructive/10",
        (state === "running" || state === "sleeping" || state === "waiting_signal") && !selected && "border-primary/30",
        (state === "retrying" || state === "awaiting_approval") && !selected && "border-warning/40"
      )}
    >
      {body}
      {(state === "running" || state === "retrying") && (
        <span aria-hidden className={cn("harness-step-track", state === "retrying" ? "text-warning" : "text-primary")} />
      )}
    </button>
  )
}

export type StepState = ReturnType<typeof stepStateOf> | "pending" | ExtraStepState

/* One colour per state, shared by the progress segments and the phase nodes so
   the strip and the board under it read as the same legend. */
export const SEGMENT: Record<StepState, string> = {
  completed: "bg-success",
  running: "bg-primary harness-segment-live",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground/40",
  disconnected: "bg-muted-foreground/40",
  pending: "bg-muted-foreground/15",
  retrying: "bg-warning harness-segment-live",
  awaiting_approval: "bg-warning",
  sleeping: "bg-primary/40",
  waiting_signal: "bg-primary/40",
}

/** A phase's own state, from its steps': any failure claims it, then any work
    in flight, and only a phase whose every step finished is done. */
function phaseState(states: StepState[]): StepState {
  if (states.some((s) => s === "failed")) return "failed"
  if (states.some((s) => s === "awaiting_approval" || s === "retrying" || s === "waiting_signal" || s === "sleeping"))
    return states.find((s) => s === "awaiting_approval" || s === "retrying") ?? states.find((s) => s === "waiting_signal" || s === "sleeping")!
  if (states.some((s) => s === "running")) return "running"
  if (states.length > 0 && states.every((s) => s === "completed")) return "completed"
  return states.some((s) => s !== "pending") ? "running" : "pending"
}

const BADGE = {
  running: ["Running", "bg-primary/10 text-primary"],
  paused: ["Paused", "bg-warning/10 text-warning"],
  failed: ["Failed", "bg-destructive/10 text-destructive"],
  completed: ["Done", "bg-success/10 text-success"],
} as const

/* ── The run's layouts ── one outline (`phasesOf`), drawn five ways. Each is
   a reading of the same facts the reader picks between: browse for
   drilling phase → step → its turn parts, the board for the run's shape, the list
   for reading every step inline, the timeline for when each step ran and for
   how long, and the flowchart for how phases join and what a running step is
   doing this second. */
export type RunView = "browse" | "board" | "list" | "timeline" | "flowchart"

export const RUN_VIEWS: { id: RunView; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: "browse", label: "Browse", icon: ListTreeIcon },
  { id: "board", label: "Board", icon: KanbanIcon },
  { id: "list", label: "List", icon: ListIcon },
  { id: "timeline", label: "Timeline", icon: GanttChartIcon },
  { id: "flowchart", label: "Flowchart", icon: NetworkIcon },
]

interface ViewProps {
  phases: PhaseView[]
  /** More than one phase — the layouts draw phase headings only then. */
  staged: boolean
  picked: string | null
  /** Toggle: a second click on the picked step puts it away. */
  pick: (id: string) => void
  active: boolean
  stepRow: StepRowComponent
  showTimestamps?: boolean
}

const stateOfStep = (step: { group: SubagentGroup | null; extra?: ExtraStepState }): StepState =>
  step.extra ?? (step.group ? stepStateOf(step.group) : "pending")
/** One name for a step wherever the run draws it — a segment on its closed
    face, a tile on its board, a row in its list (whose mark carries the group's
    id already) — so the mark flight can pair them (lib/morph.ts). A step the
    runner has not spawned has no id yet and is named by its place in the plan. */
const stepMarkKey = (step: PhaseView["steps"][number], p: number, i: number) => step.group?.id ?? `plan:${p}:${i}`
const phaseLabel = (phase: PhaseView, p: number) => (phase.name ? readableStep(phase.name) : `Phase ${p + 1}`)

/** A step's span on the clock: its start, and its last activity (now, while it
    runs). Null for one that has not started. */
function spanOf(group: SubagentGroup | null, now: number | null): [number, number] | null {
  if (!group || !group.head.startedAt) return null
  const start = group.head.startedAt
  const end = stepStateOf(group) === "running" && now !== null ? now : lastActivityAt(group.children)
  return [start, Math.max(start, end)]
}

/** Board: a column per phase, steps as tiles; one phase wraps as a grid. */
function BoardView({ phases, staged, picked, pick }: ViewProps) {
  const card = (step: PhaseView["steps"][number], p: number, i: number) => (
    <StepCard
      key={stepMarkKey(step, p, i)}
      markKey={stepMarkKey(step, p, i)}
      name={step.name}
      group={step.group}
      extra={step.extra}
      selected={step.group !== null && step.group.id === picked}
      onPick={pick}
    />
  )
  if (!staged)
    return (
      <div className="grid grid-cols-1 gap-2 @panel-sm:grid-cols-2 @panel-md:grid-cols-3">
        {phases[0].steps.map((step, i) => card(step, 0, i))}
      </div>
    )
  /* Columns that wrap rather than a strip that scrolls sideways: a scroller
     clips, and a tile flies in from the run's closed face above it. A wide
     definition gets a second row of phases instead of columns a word wide. */
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] items-start gap-2">
      {phases.map((phase, p) => {
        const own = phase.steps.map(stateOfStep)
        return (
          <section
            key={phase.name ?? p}
            aria-label={phaseLabel(phase, p)}
            className="flex min-w-0 flex-col gap-1 rounded-xl bg-foreground/[0.04] p-1.5"
          >
            <header className="flex h-5 items-center gap-2 px-1">
              <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", SEGMENT[phaseState(own)])} />
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {phaseLabel(phase, p)}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {own.filter((s) => s === "completed").length}/{own.length}
              </span>
              <PhaseHold phase={phase} />
            </header>
            {phase.steps.map((step, i) => card(step, p, i))}
          </section>
        )
      })}
    </div>
  )
}

/** List: a numbered stepper down a connector, every step's own row inline. */
function ListView({ phases, staged, stepRow: StepView, showTimestamps }: ViewProps) {
  const rows = (phase: PhaseView, p: number) =>
    phase.steps.map((step, i) =>
      step.group ? (
        <React.Fragment key={step.group.id}>
          <StepView group={step.group} showTimestamps={showTimestamps} />
          {step.extra && <ExtraPill state={step.extra} className="ms-5" />}
        </React.Fragment>
      ) : (
        <div key={`${p}:${i}`} className="flex h-6 items-center gap-2 text-sm text-muted-foreground">
          <span className="flex h-6 w-4 shrink-0 items-center justify-center">
            {step.extra ? (
              <StateMark state={step.extra} />
            ) : (
              <CircleDashedIcon aria-hidden className="size-3" />
            )}
          </span>
          <span className="sr-only">{step.extra ? `${EXTRA_LABEL[step.extra]}: ` : "pending: "}</span>
          <span className="min-w-0 flex-1 truncate">{step.name}</span>
          {step.extra ? (
            <ExtraPill state={step.extra} />
          ) : (
            <span className="shrink-0 text-xs text-muted-foreground">waiting</span>
          )}
        </div>
      )
    )
  if (!staged) return <div className="min-w-0 space-y-1">{rows(phases[0], 0)}</div>
  return (
    <ol className="min-w-0">
      {phases.map((phase, p) => {
        const own = phase.steps.map(stateOfStep)
        const state = phaseState(own)
        const last = p === phases.length - 1
        return (
          <li key={phase.name ?? p} className="flex min-w-0 gap-2">
            <span aria-hidden className="flex w-5 shrink-0 flex-col items-center">
              <span
                className={cn(
                  "mt-0.5 flex size-5 items-center justify-center rounded-full text-xs font-medium tabular-nums",
                  state === "completed" && "bg-success/10 text-success",
                  state === "running" && "bg-primary/10 text-primary",
                  state === "failed" && "bg-destructive/10 text-destructive",
                  (state === "retrying" || state === "awaiting_approval") && "bg-warning/10 text-warning",
                  (state === "sleeping" || state === "waiting_signal") && "bg-primary/10 text-primary",
                  (state === "pending" || state === "cancelled" || state === "disconnected") &&
                    "bg-muted text-muted-foreground"
                )}
              >
                {state === "completed" ? <CheckIcon className="size-3" /> : p + 1}
              </span>
              {!last && (
                <span className={cn("mt-0.5 w-px flex-1", state === "completed" ? "bg-success/30" : "bg-border")} />
              )}
            </span>
            <div className={cn("min-w-0 flex-1", !last && "pb-3")}>
              <div className="flex h-6 items-center gap-2">
                <span className="truncate text-sm font-medium">{phaseLabel(phase, p)}</span>
                <span className="ms-auto shrink-0 text-xs tabular-nums text-muted-foreground">
                  {own.filter((s) => s === "completed").length}/{own.length}
                </span>
                <PhaseHold phase={phase} />
              </div>
              <div className="min-w-0 space-y-1">{rows(phase, p)}</div>
            </div>
          </li>
        )
      })}
    </ol>
  )
}

/** Timeline: a bar per step on the run's own clock, so what ran side by side
    and what took longest are read off the drawing. */
function TimelineView({ phases, staged, picked, pick, active }: ViewProps) {
  /* Elapsed since 0 is simply now — one clock for every running bar. */
  const now = useElapsed(0, active)
  const { showTokens } = useLayoutOptionsContext()
  const spans = phases.flatMap((phase) => phase.steps.map((step) => spanOf(step.group, now)))
  const known = spans.filter((span): span is [number, number] => span !== null)
  const t0 = known.length ? Math.min(...known.map((span) => span[0])) : 0
  const t1 = Math.max(t0 + 1000, ...known.map((span) => span[1]))
  const width = t1 - t0
  let k = 0
  return (
    <div className="min-w-0 space-y-1">
      {phases.map((phase, p) => (
        <React.Fragment key={phase.name ?? p}>
          {staged && (
            <div className="flex items-center gap-1 pt-2 pb-1 text-xs font-medium text-muted-foreground first:pt-0">
              <span className="min-w-0 flex-1 truncate">{phaseLabel(phase, p)}</span>
              <PhaseHold phase={phase} />
            </div>
          )}
          {phase.steps.map((step, i) => {
            const span = spans[k++]
            const state = stateOfStep(step)
            const label = step.name || (step.group ? stepNameOf(step.group) : "")
            const group = step.group
            return (
              <div key={group?.id ?? `${p}:${i}`} className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] items-center gap-2">
                <span className={cn("truncate text-sm", state === "pending" && "text-muted-foreground")}>{label}</span>
                <div className="relative h-5 rounded-md bg-muted">
                  {span && group ? (
                    <button
                      type="button"
                      aria-pressed={picked === group.id}
                      aria-label={[label, formatElapsed(span[1] - span[0]), stepTokensLabel(group, showTokens)].filter(Boolean).join(", ")}
                      title={[label, formatElapsed(span[1] - span[0]), stepTokensLabel(group, showTokens)].filter(Boolean).join(" · ")}
                      onClick={() => pick(group.id)}
                      style={{
                        insetInlineStart: `${((span[0] - t0) / width) * 100}%`,
                        width: `max(6px, ${((span[1] - span[0]) / width) * 100}%)`,
                      }}
                      className={cn(
                        "absolute inset-y-1 rounded-md transition-[width]",
                        SEGMENT[state],
                        picked === group.id && "ring-[3px] ring-ring/50"
                      )}
                    />
                  ) : (
                    <span className="absolute inset-y-0 start-2 flex items-center text-xs text-muted-foreground">
                      waiting
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </React.Fragment>
      ))}
      {known.length > 0 && (
        <div className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] gap-2 pt-1 text-xs tabular-nums text-muted-foreground">
          <span />
          <span className="flex justify-between">
            <span>0s</span>
            <span>{formatElapsed(width)}</span>
          </span>
        </div>
      )}
    </div>
  )
}

/** Browse: the run as three levels you drill through, each taking the full
    width — the phases, then the picked phase's steps, then the picked step's
    own turn parts (its brief, rail and report, without a header row: the
    breadcrumb already says whose they are). A one-phase run starts at its
    steps. Back is the breadcrumb, or the arrow beside it. */
function BrowseView({ phases, staged, stepRow: StepView, showTimestamps }: ViewProps) {
  const [phaseAt, setPhaseAt] = React.useState<number | null>(staged ? null : 0)
  const [stepId, setStepId] = React.useState<string | null>(null)
  const phase = phaseAt === null ? null : (phases[phaseAt] ?? null)
  const step = phase?.steps.find((s) => s.group?.id === stepId)?.group ?? null
  const level = step ? 2 : phase ? 1 : 0
  const back = () => (step ? setStepId(null) : staged ? setPhaseAt(null) : undefined)

  const crumb = (label: string, onClick: (() => void) | null) =>
    onClick ? (
      <button type="button" onClick={onClick} className="min-w-0 truncate text-muted-foreground hover:text-foreground">
        {label}
      </button>
    ) : (
      <span aria-current="page" className="min-w-0 truncate font-medium text-foreground">
        {label}
      </span>
    )
  const crumbs = [
    staged ? crumb("Phases", level > 0 ? () => (setStepId(null), setPhaseAt(null)) : null) : null,
    phase ? crumb(staged ? phaseLabel(phase, phaseAt!) : "Steps", level > 1 ? () => setStepId(null) : null) : null,
    step ? crumb(stepNameOf(step), null) : null,
  ].filter(Boolean)

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <nav aria-label="Run" className="flex h-6 min-w-0 items-center gap-1 text-sm">
        {(level === 2 || (level === 1 && staged)) && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={back}
            title="Back"
            className="-ms-1 text-muted-foreground"
          >
            <ChevronLeftIcon className="size-3.5" />
          </Button>
        )}
        {crumbs.map((node, i) => (
          <React.Fragment key={i}>
            {i > 0 && <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />}
            {node}
          </React.Fragment>
        ))}
      </nav>

      {level === 0 && (
        <ol className="min-w-0 space-y-1">
          {phases.map((ph, i) => {
            const own = ph.steps.map(stateOfStep)
            const state = phaseState(own)
            const running = ph.steps.find((s) => s.group?.active)?.group
            return (
              <li key={ph.name ?? i} className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => setPhaseAt(i)}
                  className={cn(
                    "group/phase flex w-full min-w-0 flex-1 items-center gap-2 rounded-2xl border bg-card p-2 text-start transition-colors outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50",
                    state === "running" || state === "sleeping" || state === "waiting_signal"
                      ? "border-primary/30"
                      : state === "failed"
                        ? "border-destructive/30"
                        : state === "retrying" || state === "awaiting_approval"
                          ? "border-warning/40"
                          : ""
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums",
                      state === "completed" && "bg-success/10 text-success",
                      state === "running" && "bg-primary/15 text-primary",
                      state === "failed" && "bg-destructive/10 text-destructive",
                      (state === "retrying" || state === "awaiting_approval") && "bg-warning/10 text-warning",
                      (state === "sleeping" || state === "waiting_signal") && "bg-primary/10 text-primary",
                      (state === "pending" || state === "cancelled" || state === "disconnected") &&
                        "bg-muted text-muted-foreground"
                    )}
                  >
                    {state === "completed" ? <CheckIcon className="size-3" /> : i + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{phaseLabel(ph, i)}</span>
                    <span
                      className={cn(
                        "block truncate text-xs text-muted-foreground",
                        running && "harness-shimmer"
                      )}
                    >
                      {running
                        ? [stepNameOf(running), currentActivity(running)].filter(Boolean).join(" — ")
                        : `${own.length} ${own.length === 1 ? "step" : "steps"}${own.filter((st) => st === "running").length > 1 ? " in parallel" : ""}`}
                    </span>
                  </span>
                  {/* The phase's own strip — a segment per step. */}
                  <span aria-hidden className="hidden w-20 shrink-0 gap-0.5 @panel-sm:flex">
                    {own.map((st, k) => (
                      <span key={k} className={cn("h-1 flex-1 rounded-full", SEGMENT[st])} />
                    ))}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {own.filter((s) => s === "completed").length}/{own.length}
                  </span>
                  <ChevronRightIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover/phase:translate-x-0.5"
                  />
                </button>
                <PhaseHold phase={ph} />
              </li>
            )
          })}
        </ol>
      )}

      {level === 1 && phase && (
        <div className="grid min-w-0 grid-cols-1 gap-2 @panel-sm:grid-cols-2">
          {phase.steps.map((st, i) => (
            <StepCard
              key={st.group?.id ?? i}
              name={st.name}
              group={st.group}
              extra={st.extra}
              selected={false}
              onPick={setStepId}
            />
          ))}
        </div>
      )}

      {level === 2 && step && (
        <div className="min-w-0">
          <StepView key={step.id} group={step} showTimestamps={showTimestamps} variant="body" />
        </div>
      )}
    </div>
  )
}

/** One of the four states only the journal knows, as the same pill the run's
    head wears — so a step and its run say "sleeping" the same way. */
function ExtraPill({ state, className }: { state: ExtraStepState; className?: string }) {
  const [Icon] = STATE_ICON[state]
  return (
    <Badge variant="secondary" className={cn(EXTRA_BADGE[state], className)}>
      <Icon aria-hidden />
      {EXTRA_LABEL[state]}
    </Badge>
  )
}

/** The run's closed face, which is also the first line of its card: its mark,
    name and state, its shape while it is folded, and what it is on. */
function RunHead({
  open,
  onToggle,
  icon: Icon,
  name,
  badge,
  caption,
  active,
  paused,
  tint,
  segs,
}: {
  open: boolean
  onToggle: () => void
  icon: React.ComponentType<{ className?: string }>
  name: string
  badge: readonly [string, string]
  caption?: string
  active: boolean
  paused: boolean
  /** The journal's word for what the run is parked on, tinting the mark. */
  tint?: ExtraStepState | null
  /** The run's shape, a segment a step — drawn only while the run is folded:
      opened, the segments are the tiles of the board under this line. */
  segs?: React.ReactNode
}) {
  const live = active && !paused
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="group/run flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-lg text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {/* The slot every step's glyph stands in (step-row.tsx, run-chips.tsx),
          in the run's own state rather than a kind: grey at rest, the accent
          while it runs, the attention colours when it is parked. */}
      <span
        aria-hidden
        className={cn(
          "step-mark shrink-0",
          tint
            ? tint === "sleeping" || tint === "waiting_signal"
              ? "text-primary"
              : "text-warning"
            : live
              ? "text-primary"
              : "text-muted-foreground"
        )}
      >
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 shrink truncate text-sm font-medium leading-6">{name}</span>
      <Badge variant="secondary" className={cn("shrink-0", badge[1])}>
        {live && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current motion-safe:animate-pulse" />}
        {badge[0]}
      </Badge>
      {segs}
      {/* Where the line has room for a sentence; on a narrow panel the name,
          the state and the shape are the line. */}
      {caption && (
        <span
          className={cn(
            "hidden min-w-0 flex-1 truncate text-sm leading-6 text-muted-foreground @panel-sm:block",
            live && "harness-shimmer"
          )}
        >
          {caption}
        </span>
      )}
    </button>
  )
}

/** The layout picker: the run's own, and the Agents panel's with one more. */
export function RunViewTabs<V extends string>({
  views,
  value,
  onChange,
  label,
  className,
  iconOnly = false,
}: {
  views: { id: V; label: string; icon: React.ComponentType<{ className?: string }> }[]
  value: V
  onChange: (view: V) => void
  label: string
  className?: string
  /** Below `@panel-sm` only the picked tab keeps its words, so a row of five
      layouts is five marks and one name rather than two rows of wrapped
      buttons. The name stays on `title` and for a screen reader. */
  iconOnly?: boolean
}) {
  /* One row, always: a strip that cannot fit scrolls sideways (the scrollbar is
     hidden, as on every other touch strip) instead of wrapping into a second
     row that pushes the content down every time the panel is resized. */
  return (
    <div
      className={cn("flex min-w-0 gap-1 overflow-x-auto scrollbar-none", className)}
      role="group"
      aria-label={label}
    >
      {views.map((mode) => (
        <Button
          key={mode.id}
          type="button"
          variant="ghost"
          size="xs"
          title={mode.label}
          aria-label={mode.label}
          aria-pressed={value === mode.id}
          onClick={() => onChange(mode.id)}
          className={cn(
            "shrink-0 pointer-coarse:h-8 pointer-coarse:px-3",
            value === mode.id ? "bg-muted text-foreground" : "text-muted-foreground"
          )}
        >
          <mode.icon aria-hidden />
          <span className={cn(iconOnly && value !== mode.id && "hidden @panel-sm:inline")}>{mode.label}</span>
        </Button>
      ))}
    </div>
  )
}

/** One outline in the picked layout, with the picked step opened under it.
    Owns the pick, so a run card and the Agents panel each keep their own. */
export function RunLayout({
  phases,
  view,
  active,
  stepRow: StepView,
  showTimestamps,
  fill = false,
}: {
  phases: PhaseView[]
  view: RunView
  active: boolean
  stepRow: StepRowComponent
  showTimestamps?: boolean
  /** The flowchart takes the whole of a flex column, and a picked step
      scrolls in a strip under it — the Agents panel, where the drawing is
      the panel. Without it (a card in the scrolling transcript, which has no
      height to fill) the chart bleeds to the card's edges at a height of its
      own. Only the flowchart reads it; the other layouts scroll. */
  fill?: boolean
}) {
  const [picked, setPicked] = React.useState<string | null>(null)
  const { showTokens } = useLayoutOptionsContext()
  /* A second click on the picked card puts it away again. */
  const pick = (id: string) => setPicked((current) => (current === id ? null : id))
  const pickedStep = picked
    ? (phases.flatMap((phase) => phase.steps).find((step) => step.group?.id === picked)?.group ?? null)
    : null
  /* A run with a hold is always drawn with its headings, so the toggle has
     somewhere to sit even when it is the only phase there is. */
  const staged = phases.length > 1 || phases.some((phase) => phase.hold)
  const viewProps: ViewProps = { phases, staged, picked, pick, active, stepRow: StepView, showTimestamps }
  const holds = phases.filter((phase) => phase.hold)
  return (
    <div className={cn("flex min-w-0 flex-col", fill ? "min-h-0 flex-1" : "gap-3")}>
      {/* The flowchart has no headings, so its runs' toggles stand above it. */}
      {view === "flowchart" && holds.length > 0 && (
        <div className={cn("flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground", fill && "px-3 py-1")}>
          {holds.map((phase, i) => (
            <span key={i} className="inline-flex min-w-0 items-center gap-0.5">
              <span className="truncate">{phase.name}</span>
              <PhaseHold phase={phase} />
            </span>
          ))}
        </div>
      )}
      {view === "flowchart" && (
        <div
          className={cn(
            "flex flex-col",
            fill ? "min-h-0 flex-1" : "-mx-3 h-[min(70vh,600px)] min-h-64 border-y"
          )}
        >
          <React.Suspense fallback={<div className="flex-1" />}>
            <WorkflowGraph
              phases={phases.map((phase) => ({
                name: phase.name,
                steps: phase.steps.map((step) => ({
                  id: step.group?.id ?? null,
                  name: step.name || (step.group ? stepNameOf(step.group) : ""),
                  state: stateOfStep(step),
                  startedAt: step.group?.head.startedAt,
                  updates: step.group?.active ? recentActivity(step.group) : undefined,
                  result: step.group && !step.group.active ? stepResultOf(step.group) : undefined,
                  tokens: stepTokensLabel(step.group, showTokens) ?? undefined,
                })),
              }))}
              selectedId={pickedStep ? picked : null}
              onSelect={pick}
            />
          </React.Suspense>
        </div>
      )}
      {view === "board" && <BoardView {...viewProps} />}
      {view === "list" && <ListView {...viewProps} />}
      {view === "timeline" && <TimelineView {...viewProps} />}
      {view === "browse" && <BrowseView {...viewProps} />}
      {/* The picked step opens as the same row it would be on its own, under
          the drawing — the transcript stays in place. List and browse already
          draw their steps' rows. */}
      {pickedStep && view !== "list" && view !== "browse" && (
        <div
          className={cn(
            "min-w-0 border-t pt-3",
            fill && view === "flowchart" && "max-h-[45%] shrink-0 overflow-y-auto px-3 pb-3"
          )}
        >
          <StepView group={pickedStep} showTimestamps={showTimestamps} />
        </div>
      )}
    </div>
  )
}

/** The run's shape: one segment per step in outline order, phases parted by a
    wider gap (the prototypes' `.ax-segs`), so a folded run says how it is built
    and how far along it is. Each segment is named for its step, which is what
    lets it fly to that step's tile when the run opens. */
function RunSegs({ phases }: { phases: PhaseView[] }) {
  if (!phases.some((phase) => phase.steps.length > 0)) return null
  return (
    <span className="run-segs" aria-hidden>
      {phases.map((phase, p) =>
        phase.steps.map((step, i) => (
          <span
            key={stepMarkKey(step, p, i)}
            data-mark-chip={stepMarkKey(step, p, i)}
            data-phase-start={p > 0 && i === 0 ? "" : undefined}
            title={step.name || (step.group ? stepNameOf(step.group) : "")}
            className={cn("run-seg transition-colors", SEGMENT[stateOfStep(step)])}
          />
        ))
      )}
    </span>
  )
}

/**
 * Every agent a thread launched as one outline, in transcript order — so the
 * run layouts read the whole thread the way they read one run: a workflow
 * keeps its own phases (named after the run), a batch is a phase, and each
 * stretch of lone subagents between them is one.
 */
export function agentOutline(rows: Row[]): PhaseView[] {
  const phases: PhaseView[] = []
  let loose: PhaseView | null = null
  for (const row of rows) {
    if (row.kind === "subagent-group") {
      if (!loose) phases.push((loose = { name: "Subagents", steps: [] }))
      loose.steps.push({ name: "", group: row })
      continue
    }
    if (row.kind === "workflow-group") {
      const hold = holdOf(row)
      phasesOf(row).forEach((phase, i) =>
        phases.push({ ...phase, name: phase.name ? `${row.name} · ${phase.name}` : row.name, hold: i === 0 ? hold : undefined })
      )
    } else if (row.kind === "subagent-batch") {
      phases.push({ name: batchNameOf(row), steps: row.steps.map((group) => ({ name: "", group })) })
    } else continue
    loose = null
  }
  return phases
}

/** The journal's extra states laid over the transcript's outline. The steps
    stay the transcript's — a group per spawned step — and only a step the run's
    REST view has an opinion about (retrying, parked on a person, a clock or a
    signal) gains `extra`. A settled run has none: whatever it was parked on is
    over. */
function withExtras(phases: PhaseView[], run: WorkflowRunView | undefined): PhaseView[] {
  if (!run) return phases
  return phases.map((phase) => ({
    ...phase,
    steps: phase.steps.map((step) => {
      const head = step.group?.head
      const info = head?.kind === "subagent" ? head.workflow : undefined
      const sessionId = head?.kind === "subagent" ? head.sessionId : null
      const rest = restStepFor(run, sessionId, info?.step ?? step.slug ?? step.name)
      if (!rest) return step
      if (!isTerminalRun(run.status) && isExtraState(rest.status)) return { ...step, extra: rest.status }
      return { ...step, group: settledBy(step.group, rest.status, run.status) }
    }),
  }))
}

/** The journal's word on a step, over the transcript's. The transcript reads a
    step off its subagent row, and that row can be wrong in both directions: a
    `running` row whose end was said while this device was away, or a
    `disconnected` one an old client settled when the launching turn ended. The
    run's view is folded from the journal, so where it has said a step ended (or
    is still running), that is what the step is. */
function settledBy(
  group: SubagentGroup | null,
  status: WorkflowRunView["steps"][number]["status"],
  runStatus: WorkflowRunView["status"]
): SubagentGroup | null {
  if (!group || group.head.kind !== "subagent") return group
  const state: SubagentItem["state"] | null =
    status === "completed" || status === "failed" || status === "cancelled"
      ? status
      : status === "running" && !isTerminalRun(runStatus)
        ? "running"
        : null
  if (state === null || group.head.state === state) return group
  return { ...group, head: { ...group.head, state }, active: state === "running" }
}

/** How often a card re-reads its run when the server cannot push its journal
    (no events socket, or it is down — `useWorkflowRun` stands the poll down
    otherwise): briskly while open, lazily while folded (the badge and the hold
    toggle still have to be right), never once settled. */
/* The run's body opening, and the same two timings as the segments' flight to
   their tiles is told them (lib/morph.ts), so both move on one clock. */
const RUN_OPEN = { duration: 0.4, ease: [0.16, 1, 0.3, 1] as const }
const RUN_FOLD = { open: foldTiming(RUN_OPEN), close: foldTiming(DISCLOSE_EXIT) }

const POLL_OPEN_MS = 2_000
const POLL_FOLDED_MS = 10_000

type RunTab = "steps" | "state" | "logs"

/**
 * A set of subagents in the transcript — a harness workflow run, or the N
 * workers an agent fired side by side — as **an expandable run card**.
 *
 * Folded, the card is a header (name, state, readings, the hold toggle), the
 * line about what is being written right now, and a segmented progress strip:
 * one segment per step in definition order, phases separated by a wider gap,
 * so the run's whole shape and how far along it is read at a glance. Opened,
 * it is a board: a column per phase, in the order they run, each headed by its
 * name and `done/total`, its steps compact cards (state, name, elapsed, and
 * what a running one is on). Clicking a card opens that step under the board
 * as the same subagent row it would be on its own. A flat definition and every
 * batch are one unnamed phase, so their cards wrap as a grid instead.
 *
 * A workflow knows its shape up front and a batch does not — the plan rides
 * every workflow spawn's `_meta`, so the strip and the board are whole from
 * the first spawn, the steps ahead of the run drawn as pending.
 */
function RunRow({
  name,
  steps: runSteps,
  plan,
  icon: Icon,
  countNoun,
  showTimestamps,
  stepRow: StepView,
  paused: transcriptPaused = false,
  hold: transcriptHold,
  runRef,
  dockKey,
  where: place,
}: {
  /** The run's name for the dock (`RunDockContext`) and for its flight there. */
  dockKey?: string
  /** `dock`: this is the run drawn on the composer, past the turn that
      launched it — the same capsule, bottom-anchored and folded until asked. */
  where?: "dock"
  name: string
  steps: SubagentGroup[]
  plan?: WorkflowGroup["plan"]
  /** The run is held (a harness workflow's `_daedalus/workflow_state`). */
  paused?: boolean
  /** The hold toggle's address, from the transcript. Drawn in the header,
      outside the disclosure button, because a button may not hold a button. */
  hold?: RunHold
  /** Where the run's own view lives (`GET /api/sessions/:id/workflows/:runId`).
      Absent for a batch of subagents and for a native Claude Code run, which
      have no run of ours behind them. */
  runRef?: { sessionId: string; runId: string }
  icon: React.ComponentType<{ className?: string }>
  /** What the `2/9` counts — "steps" of a definition, "done" of a batch, which
      has no shape beyond the workers in it. */
  countNoun: string
  showTimestamps?: boolean
  stepRow: StepRowComponent
}) {
  const view = useLayoutOptionsContext()
  const basePhases = phasesOf({ steps: runSteps, plan })
  /* The board is what the run's closed face opens into: its segments are the
     board's tiles. The other layouts are a pick away, as before. */
  const [runView, setRunView] = React.useState<RunView>("board")
  const [tab, setTab] = React.useState<RunTab>("steps")
  const transcriptActive = runSteps.some((step) => step.active)
  const declaredTotal = Math.max(
    0,
    ...runSteps.map((s) => (s.head.kind === "subagent" ? (s.head.workflow?.total ?? 0) : 0))
  )

  /* A run that is running when it mounts opens itself, and then stays where
     the reader leaves it; the view option re-applies the default. */
  /* Remembered across the row going dormant (`lib/row-open`), keyed by the
     run's first step: a revived card that opened itself while it ran must not
     come back closed because it is no longer running. */
  const [rowOpen, setRowOpen] = useRowState(
    runSteps[0] && `wf:${runSteps[0].id}`,
    transcriptActive || view.showToolDetails,
    view.showToolDetails
  )
  const firstSetting = React.useRef(view.showToolDetails)
  React.useEffect(() => {
    if (firstSetting.current === view.showToolDetails) return
    firstSetting.current = view.showToolDetails
    setRowOpen(view.showToolDetails)
  }, [view.showToolDetails])
  /* On the composer the run is a line until it is asked for: it stands over
     the transcript's foot, and its place there is to be in reach, not read. */
  const [dockOpen, setDockOpen] = React.useState(false)
  const docked = place === "dock"
  const open = docked ? dockOpen : rowOpen
  const setOpen = docked ? setDockOpen : setRowOpen

  /* The run's own view: what the transcript cannot carry — gates, state,
     artifacts, logs, budgets, and the steps' journal-only states. It *adds to*
     the transcript's step list (and corrects a step's state, `withExtras`) and
     never replaces it. Always read once when there is a run behind the card: the transcript alone
     cannot say a run is over (a run between steps, or a step whose row was
     settled by a turn ending, looks finished), and gating the read on the
     transcript's own guess drew "Done" on a folded card until opening it
     enabled the read. A settled run is read once and never again
     (`useWorkflowRun`: terminal is never stale and never polled). */
  const query = useWorkflowRun(runRef?.sessionId, runRef?.runId, {
    enabled: runRef !== undefined,
    poll: open ? POLL_OPEN_MS : POLL_FOLDED_MS,
  })
  const rest = query.data
  const restLive = rest !== undefined && !isTerminalRun(rest.status)
  /* The transcript flipping (a step settling, the hold toggling) is news the
     poll would only hear up to a period later. */
  const { refetch } = query
  const transcriptKey = `${transcriptActive}:${transcriptPaused}:${runSteps.length}`
  const seenKey = React.useRef(transcriptKey)
  React.useEffect(() => {
    if (seenKey.current === transcriptKey) return
    seenKey.current = transcriptKey
    if (runRef) void refetch()
  }, [transcriptKey, runRef, refetch])

  const phases = withExtras(basePhases, rest)
  const staged = phases.length > 1
  const all = phases.flatMap((p) => p.steps)
  const stateOf = stateOfStep
  /* A settled run's view is the last word: a transcript row still reading
     running after the run ended is a missed end, not a live step. */
  const active = rest ? restLive : transcriptActive
  const paused = transcriptPaused || rest?.status === "paused"
  const states = all.map(stateOf)
  const done = states.filter((s) => s === "completed").length
  const failedCount = states.filter((s) => s === "failed").length
  const headline = restLive ? headlineState(rest.steps) : null
  const hold: RunHold | undefined =
    transcriptHold ??
    (restLive && runRef ? { ...runRef, paused: rest.status === "paused" } : undefined)
  /* The outline's count, so "1/9 steps" is honest while the later steps have
     not been spawned yet; a run with no outline falls back to what arrived. */
  const total = Math.max(all.length, declaredTotal)
  const started = runSteps.map((step) => step.head.startedAt)
  const startedAt = started.length ? Math.min(...started) : 0
  /* Live while it runs; once settled, start-to-last-activity — an
     approximation, and the honest one available (see `lastActivityAt`). */
  const liveMs = useElapsed(startedAt, active && startedAt > 0)
  const settledEnd = Math.max(0, ...runSteps.map((s) => lastActivityAt(s.children)))
  const ms = active ? liveMs : settledEnd > startedAt ? settledEnd - startedAt : null
  /* The run's cost is its steps' — a workflow spends nothing of its own. */
  const tokens = view.showTokens ? sumUsage(runSteps.map(stepUsage)) : null
  const runningStep = all.find((step) => !step.extra && step.group && stateOf(step) === "running")?.group ?? null
  const runningPhase = runningStep
    ? (phases.find((phase) => phase.steps.some((s) => s.group === runningStep))?.name ?? null)
    : null
  const where = runningStep ? [runningPhase, stepNameOf(runningStep)].filter(Boolean).join(" · ") : ""
  /* What a parked run says it is parked on: the first gate's own words, else
     the name of the step. */
  const parked = headline
    ? [
        EXTRA_LABEL[headline],
        waitingGates(rest!.gates)[0]?.text ?? rest!.steps.find((s) => s.status === headline)?.name,
      ]
        .filter(Boolean)
        .join(" — ")
    : ""
  /* Which step is being written and what it is on this second; settled, the
     line admits to a failure instead, so a folded run never hides one. */
  const caption = paused
    ? where
    : parked && !runningStep
      ? parked
      : runningStep
        ? [where, currentActivity(runningStep)].filter(Boolean).join(" — ")
        : failedCount > 1
          ? `${failedCount} steps failed`
          : failedCount === 1
            ? `${stepNameOf(all.find((s) => stateOf(s) === "failed")!.group!)} failed`
            : rest?.error && !restLive
              ? rest.error
              : undefined
  const badge: readonly [string, string] = paused
    ? BADGE.paused
    : headline && !runningStep
      ? [EXTRA_LABEL[headline], EXTRA_BADGE[headline]]
      : (rest && RUN_BADGE[rest.status]) ||
        BADGE[active ? "running" : failedCount > 0 || rest?.status === "failed" ? "failed" : "completed"]
  const tint = paused ? null : headline

  /* The head's readings and the shape strip are declared once for the card. */
  const meta = (
    <StepMeta
      parts={[
        total > 0 ? `${done}/${total} ${countNoun}` : null,
        ms !== null && ms >= 2000 ? formatElapsed(ms) : null,
        tokens ? <TokenSummary usage={tokens} label="This run" /> : null,
      ]}
    />
  )
  const layouts = (
    <>
      <RunViewTabs
        views={RUN_VIEWS}
        value={runView}
        onChange={setRunView}
        label="Run view"
        iconOnly
      />
      <RunLayout phases={phases} view={runView} active={active} stepRow={StepView} showTimestamps={showTimestamps} />
    </>
  )

  const stepsBody =
    all.length === 0 ? (
      <div className={cn("text-sm text-muted-foreground", active && "harness-shimmer")}>
        {active ? "Starting…" : "No steps ran"}
      </div>
    ) : (
      layouts
    )

  /* The journal's half, when the server gave it: meters and gates stand above
     the steps (a gate wants an answer, so it is never behind a tab), and the
     state and the log are tabs of their own, drawn only when they hold
     something. */
  const hasState = rest ? hasStateOrArtifacts(rest) : false
  const hasLogs = (rest?.logs.length ?? 0) > 0
  const tabs = [
    { id: "steps" as const, label: "Steps", icon: ListTreeIcon },
    ...(hasState ? [{ id: "state" as const, label: "State & artifacts", icon: BracesIcon }] : []),
    ...(hasLogs ? [{ id: "logs" as const, label: `Logs (${rest!.logs.length})`, icon: ScrollTextIcon }] : []),
  ]
  const shownTab = tabs.some((t) => t.id === tab) ? tab : "steps"
  const steps = (
    <>
      {rest && runRef && rest.gates.length > 0 && <GatePanel gates={rest.gates} run={runRef} live={restLive} />}
      {rest && <BudgetMeters run={rest} />}
      {tabs.length > 1 && (
        <RunViewTabs views={tabs} value={shownTab} onChange={setTab} label="Run section" />
      )}
      {shownTab === "steps" && stepsBody}
      {shownTab === "state" && rest && <RunStatePanel run={rest} />}
      {shownTab === "logs" && rest && <RunLogs logs={rest.logs} />}
    </>
  )

  const systemReducedMotion = useReducedMotion()
  const reduceMotion = view.calmMotion || !!systemReducedMotion
  const capRef = React.useRef<HTMLDivElement>(null)
  const bodyRef = React.useRef<HTMLDivElement>(null)

  /* ── One capsule, in the transcript or on the composer — never both ──
     (the prototypes' `runCapsule`). A run that is still going once the turn
     that launched it is over leaves its row for the composer, where it stays in
     reach while the thread is read, and comes back when it settles. The thread
     view says which runs are past their turn (`RunDockContext`) and mounts the
     docked instance; both instances read the same run, so they agree about when
     it is live, and whichever stops drawing hands its box to the other as a
     flight (lib/morph.ts): taken off in the render that drops it, where the DOM
     still shows it, and landed by the one that mounted. */
  const dockIds = React.useContext(RunDockContext)
  const away = !docked && !!runRef && !!dockKey && active && !!dockIds?.has(dockKey)
  const drawn = docked ? active : !away
  const flight = runRef && dockKey ? (`run-${dockKey}` as const) : null
  const wasDrawn = React.useRef(drawn)
  if (wasDrawn.current !== drawn) {
    wasDrawn.current = drawn
    if (!drawn && flight && !reduceMotion) takeoff(flight, capRef.current)
  }
  React.useLayoutEffect(() => {
    if (!drawn || !flight) return
    land(flight, capRef.current)
    /* The docked run can also leave by unmounting — the thread saying nothing
       is in the background any more — which no render of its own precedes. */
    if (!docked) return
    const el = capRef.current
    return () => {
      if (el?.isConnected) takeoff(flight, el)
    }
  }, [drawn, flight, docked])
  /* Opened, each segment of the closed face flies to the tile of the step it
     stands for and grows into it; folded, the tiles fly back up into the line. */
  useMarkMorph(capRef, !open, RUN_FOLD, reduceMotion, { scale: true, max: 40 })
  /* The frame says the state: parked on a person or a retry, waiting on a
     clock or a signal, or settled with a failure in it. */
  const tone = paused
    ? undefined
    : tint === "awaiting_approval" || tint === "retrying"
      ? "warn"
      : tint
        ? "wait"
        : !active && (failedCount > 0 || rest?.status === "failed")
          ? "failed"
          : undefined
  const toggle = () => setOpen((v) => !v)

  if (docked && !drawn) return null
  if (away) return <RunAnchor name={name} dockKey={dockKey!} />

  const capsule = (
    <div
      ref={capRef}
      data-run=""
      data-wide=""
      data-where={place}
      data-still={docked && reduceMotion ? "" : undefined}
      data-run-docked={docked ? dockKey : undefined}
      data-open={open ? "" : undefined}
      data-live={active && !paused && !tone ? "" : undefined}
      data-tone={tone}
      /* A run in the transcript is a group card, like a group of steps
         (`data-outline`, index.css): banded header, body inside the card under
         the name. On the composer it keeps its capsule. */
      data-outline={docked ? undefined : ""}
      className={cn("run-cap", !docked && "my-2")}
    >
      <span aria-hidden data-cap-ground="" />
      {/* One line where there is room for one: the head, the hold, the
          readings, the chevron. Below `@panel-sm` the readings wrap under the
          name, aligned with it (the mark is 20px and the gap 8px) — beside the
          title they took its whole line on a phone. */}
      <div
        data-cap-head=""
        className={cn(
          "flex min-w-0 items-center gap-x-2",
          /* Docked, it is one line whatever the width: the slot it stands in
             is a line tall, and the readings step aside on a narrow panel. */
          /* In the transcript the head is a group's header line wearing the
             run's tone as a band (index.css, "A run in the transcript"); on the
             composer it is the capsule's head, inset as it has always been. */
          docked ? "px-2.5 py-1" : "step-line group/run flex-wrap gap-y-0.5 @panel-sm:flex-nowrap"
        )}
      >
        <RunHead
          open={open}
          onToggle={toggle}
          icon={Icon}
          name={name}
          badge={badge}
          caption={caption}
          active={active}
          paused={paused}
          tint={tint}
          segs={open ? null : <RunSegs phases={phases} />}
        />
        {hold && (
          <span className="flex h-7 shrink-0 items-center">
            <WorkflowHold {...hold} />
          </span>
        )}
        {/* The head's button is the control; this is its affordance, and a
            second pointer target at the line's end — the first line's on a
            narrow panel, where the readings wrap under it. */}
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          onClick={toggle}
          className="grid size-4 shrink-0 place-items-center text-muted-foreground transition-colors hover:text-foreground @panel-sm:order-last"
        >
          {/* The chevron a group's header wears (`GroupChevron`): a run's head
              is the same kind of line, so the mark is bare and the same size. */}
          <ChevronRightIcon className={cn("size-4 transition-transform duration-300", open && "rotate-90")} />
        </button>
        <div
          className={cn(
            "min-h-5 min-w-0 items-center",
            docked
              ? "hidden shrink-0 @panel-sm:flex"
              : "flex basis-full ps-7 @panel-sm:shrink-0 @panel-sm:basis-auto @panel-sm:ps-0"
          )}
        >
          {meta}
        </div>
      </div>
      <div data-cap-body="">
        <AnimatePresence initial={false}>
          {open && (
            <m.div
              key="run-body"
              ref={bodyRef}
              initial={reduceMotion ? false : { height: 0 }}
              animate={{ height: "auto" }}
              exit={{ height: 0, transition: reduceMotion ? { duration: 0 } : DISCLOSE_EXIT }}
              transition={reduceMotion ? { duration: 0 } : RUN_OPEN}
              /* The body clips while it grows, and a tile on its way in from
                 the head starts above it: the clip is opened upward for the
                 flight and dropped once it has landed. */
              onAnimationStart={() => {
                if (bodyRef.current)
                  Object.assign(bodyRef.current.style, {
                    overflow: "visible",
                    clipPath: "inset(-48px -12px 0px -12px)",
                  })
              }}
              onAnimationComplete={(definition) => {
                if (!finishedOpening(definition) || !bodyRef.current) return
                bodyRef.current.style.clipPath = ""
                /* Docked, the board is capped to the room over the composer
                   and scrolls inside it — once the tiles have landed, because
                   a scroller clips what flies in over its top edge. */
                if (docked) bodyRef.current.style.overflow = "hidden auto"
              }}
              className={cn("overflow-hidden", docked && "max-h-[min(60dvh,30rem)] overscroll-contain")}
            >
              <div className={cn("flex min-w-0 flex-col gap-3 pt-3 pb-1.5", docked && "border-t")}>{steps}</div>
            </m.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
  /* The docked capsule's slot is a line tall and the capsule is anchored to
     its foot, so opening it grows upward over the transcript and the height
     the composer reserves (`--composer-dock-h`) never moves with it. The last
     slot tucks onto the composer's own top padding. An open one stands over
     its neighbours by its own `z-index` (index.css). */
  return docked ? (
    <div className="pointer-events-auto relative h-9 last:-mb-1">{capsule}</div>
  ) : (
    capsule
  )
}

/** Which runs are past the turn that launched them while the thread still has
    work in the background — the thread view's reading (`thread-view.tsx`), by
    `WorkflowGroup` id. A run in it that is still live is drawn on the composer
    and leaves this line in its row. Absent (a helper transcript, the
    inspector), every run stays where it is. */
export const RunDockContext = React.createContext<ReadonlySet<string> | null>(null)

/** Where a docked run was: one line saying where it went, which takes the
    reader's focus there. */
function RunAnchor({ name, dockKey }: { name: string; dockKey: string }) {
  const find = (event: React.MouseEvent<HTMLButtonElement>) => {
    const dock = event.currentTarget
      .closest("[data-morph-scope]")
      ?.querySelector<HTMLElement>(`[data-run-docked="${CSS.escape(dockKey)}"]`)
    dock?.querySelector<HTMLElement>("button[aria-expanded]")?.focus()
    pulse(dock)
  }
  return (
    <button
      type="button"
      onClick={find}
      className="my-2 flex w-full min-w-0 items-center gap-2 rounded-[10px] border border-dashed px-2.5 py-1.5 text-start text-xs leading-5 text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.03] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <ArrowDownIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">
        <span className="font-medium text-foreground">{name}</span> is on the composer while it works past this turn
      </span>
    </button>
  )
}

/** A harness workflow run (`WorkflowGroup`) as the row above. */
export const WorkflowRun = React.memo(function WorkflowRun({
  group,
  showTimestamps,
  stepRow,
  where,
}: {
  group: WorkflowGroup
  showTimestamps?: boolean
  stepRow: StepRowComponent
  /** Drawn on the composer rather than in its row (`RunRow`). */
  where?: "dock"
}) {
  const hold = holdOf(group)
  /* Paused is read off the steps even once the toggle is gone, for the badge. */
  const paused = group.steps.some((s) => s.head.kind === "subagent" && s.head.workflow?.paused)
  /* A native (Claude Code) run has no thread of ours behind it: its steps
     carry no `sessionId` stamp, so it has no run to read and draws as before. */
  const info = group.steps.map((s) => (s.head.kind === "subagent" ? s.head.workflow : undefined)).find(Boolean)
  const runRef = info?.sessionId
    ? { sessionId: info.sessionId, runId: group.id.slice("workflow:".length) }
    : undefined
  return (
    <RunRow
      name={group.name}
      steps={group.steps}
      plan={group.plan}
      icon={WorkflowIcon}
      countNoun="steps"
      showTimestamps={showTimestamps}
      stepRow={stepRow}
      paused={paused}
      hold={hold}
      runRef={runRef}
      dockKey={group.id}
      where={where}
    />
  )
})
WorkflowRun.displayName = "WorkflowRun"

/** The hold toggle on a run's row. Posts straight to the run's route: the
    answer comes back as the journaled `_daedalus/workflow_state`, which is
    what redraws the card — so nothing is set here. */
function WorkflowHold({ sessionId, runId, paused }: { sessionId: string; runId: string; paused: boolean }) {
  const settings = useServer()
  const [busy, setBusy] = React.useState(false)
  const toggle = async () => {
    setBusy(true)
    try {
      await api(settings, `/api/sessions/${sessionId}/workflows/${runId}/${paused ? "resume" : "pause"}`, {
        method: "POST",
        body: "{}",
      })
    } catch (err) {
      reportError(err, paused ? "Couldn't resume the workflow" : "Couldn't pause the workflow")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      disabled={busy}
      onClick={() => void toggle()}
      title={paused ? "Resume the workflow" : "Pause the workflow after the steps in flight"}
      // No margin of its own: it is the row's own trailing slot now, so the
      // row's gap is the gap (see StepRow's `control`).
      className={cn("pointer-coarse:size-8", paused ? "text-primary hover:text-primary" : "text-muted-foreground")}
    >
      {paused ? <PlayIcon /> : <PauseIcon />}
      <span className="sr-only">{paused ? "Resume" : "Pause"}</span>
    </Button>
  )
}

function batchNameOf(group: SubagentBatch): string {
  const kinds = new Set(
    group.steps
      .map((step) => (step.head.kind === "tool" ? extractSubagent(step.head)?.agentType : step.head.name))
      .filter((kind): kind is string => Boolean(kind))
  )
  const count = group.steps.length
  return kinds.size === 1 ? `${count} × ${[...kinds][0]}` : `${count} subagents`
}

/**
 * The subagents an agent fired side by side (`SubagentBatch`) as the same row.
 * No definition wrote this one, so its name has to be read off the workers
 * themselves: the kind of agent when they all agree — which is the common
 * case, since a batch is usually one job split N ways — and a plain count when
 * they do not. Never a step's own description: three of them would have to fit
 * on one line, and the list says all three in full.
 */
export const SubagentBatchRun = React.memo(function SubagentBatchRun({
  group,
  showTimestamps,
  stepRow,
}: {
  group: SubagentBatch
  showTimestamps?: boolean
  stepRow: StepRowComponent
}) {
  return (
    <RunRow
      name={batchNameOf(group)}
      steps={group.steps}
      icon={BotIcon}
      countNoun="done"
      showTimestamps={showTimestamps}
      stepRow={stepRow}
    />
  )
})
SubagentBatchRun.displayName = "SubagentBatchRun"
