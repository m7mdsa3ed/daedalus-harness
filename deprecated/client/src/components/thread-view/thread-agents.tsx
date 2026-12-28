/* ── The Agents reading ──
   Every subagent and workflow run of a thread, as one outline with the
   reader's choice of layout and a filter by state. It is the Agents section of
   the Details panel (`thread-details.tsx`); it was a panel of its own. */
import * as React from "react"
import { ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, LocateIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Empty } from "@/components/empty"
import { PanelToolbar } from "@/components/workspace/primitives"
import { inspectorPrefs, setInspectorPref } from "@/lib/inspector"
import { cn } from "@/lib/utils"
import {
  agentOutline,
  RUN_VIEWS,
  RunLayout,
  RunViewTabs,
  SEGMENT,
  stepStateOf,
  type StepRowComponent,
} from "@/components/workflow-run"
import { SubagentStep } from "@/components/thread-items/rows"
import { thoughtsGroup, useLayoutOptions, LayoutOptionsContext } from "@/lib/layout-options"
import { hasEarlier, workLive, type ThreadState } from "@/lib/store"
import { formatTokens, sumUsage } from "@/lib/tokens"
import { buildRows, subagentLabel, type Row, type SubagentGroup } from "@/lib/transcript-rows"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Spinner } from "@/components/ui/spinner"
import { useNow } from "@/components/composer/agents-indicator"

/** Every subagent group in a thread's rows, nested ones included. */
export function activityGroups(rows: Row[]): SubagentGroup[] {
  const groups: SubagentGroup[] = []
  for (const row of rows) {
    if (row.kind === "workflow-group" || row.kind === "subagent-batch") {
      groups.push(...activityGroups(row.steps))
    } else if (row.kind === "subagent-group") {
      groups.push(row, ...activityGroups(row.children))
    }
  }
  return groups
}

/** A transcript row the Agents section reads: a subagent, a workflow run or a
    batch of parallel subagents — the three shapes `agentOutline` folds into
    one outline. */
type AgentRow = Extract<Row, { kind: "subagent-group" | "workflow-group" | "subagent-batch" }>
const isAgentRow = (row: Row): row is AgentRow =>
  row.kind === "subagent-group" || row.kind === "workflow-group" || row.kind === "subagent-batch"
const stepsOf = (row: AgentRow): SubagentGroup[] => (row.kind === "subagent-group" ? [row] : row.steps)

type AgentFilter = "all" | "running" | "done" | "failed"
/* Per agent, so a filter means the same thing in every layout. */
const AGENT_FILTERS: Record<AgentFilter, (step: SubagentGroup) => boolean> = {
  all: () => true,
  running: (step) => step.active,
  done: (step) => !step.active && stepStateOf(step) === "completed",
  failed: (step) => !step.active && stepStateOf(step) !== "completed",
}

/** Scrolls the transcript to an agent's row — the panel's, read by `LocatableStep`. */
const AgentJumpContext = React.createContext<((id: string) => void) | null>(null)

/** A step row with a locate button beside it. Module-level, with the jump in
    context, so its identity is stable and an open row does not remount on
    every render. A `body` has no header to sit beside, so it gets none. */
function LocatableStep(props: React.ComponentProps<StepRowComponent>) {
  const jump = React.useContext(AgentJumpContext)
  if (props.variant === "body" || !jump) return <SubagentStep {...props} />
  return (
    <div className="group/agent flex min-w-0 items-start gap-1">
      <div className="min-w-0 flex-1">
        <SubagentStep {...props} />
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        onClick={() => jump(props.group.id)}
        className="opacity-0 group-hover/agent:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
        title="Show in the transcript"
      >
        <LocateIcon aria-hidden />
      </Button>
    </div>
  )
}

/** Each workflow run and each subagent has its own layout; only the workers
    within one workflow/batch share an outline. Rows use the reader's own view
    options, so a rail groups its tools here as it does in the transcript. */
export function AgentsTab({
  thread,
  groups,
  onJump,
  embedded = false,
}: {
  thread: ThreadState
  groups: SubagentGroup[]
  onJump: (id: string) => void
  /** Inside the Details column, which is the scroller: no scroller of its own. */
  embedded?: boolean
}) {
  const options = useLayoutOptions()
  const { agentsView: view } = inspectorPrefs.use()
  const [filter, setFilter] = React.useState<AgentFilter>("all")
  const rows = React.useMemo(
    () =>
      buildRows(
        thread.items,
        options.groupTools,
        workLive(thread),
        false,
        !options.expandEdits,
        false,
        undefined,
        options.groupNotes,
        thoughtsGroup(options),
        options.groupSimilar
      ).filter(isAgentRow),
    [
      thread.items,
      thread.turnActive,
      thread.background,
      options.groupTools,
      options.expandEdits,
      options.groupNotes,
      options.thoughtStep,
      options.answersOnly,
      options.groupSimilar,
    ]
  )
  const entries = React.useMemo(
    () =>
      rows.flatMap((row) =>
        row.kind === "subagent-batch"
          ? row.steps.map((group) => ({ key: group.id, phases: agentOutline([group]) }))
          : [{ key: row.id, phases: agentOutline([row]) }]
      ),
    [rows]
  )
  if (rows.length === 0)
    return (
      <div className="p-3">
        <Empty>{hasEarlier(thread) ? "No subagents in what is loaded of this thread." : "No subagents in this thread yet."}</Empty>
      </div>
    )

  const steps = rows.flatMap(stepsOf)
  const tokens = sumUsage(groups.map((group) => (group.head.kind === "subagent" ? group.head.usage : null)))
  const match = AGENT_FILTERS[filter]
  /* "All" keeps a workflow's steps that have not started, so its shape stays whole. */
  const shownEntries = entries
    .map((entry) => ({
      ...entry,
      phases:
        filter === "all"
          ? entry.phases
          : entry.phases
              .map((phase) => ({ ...phase, steps: phase.steps.filter((step) => step.group && match(step.group)) }))
              .filter((phase) => phase.steps.length > 0),
    }))
    .filter((entry) => entry.phases.length > 0)

  return (
    <LayoutOptionsContext.Provider value={options}>
      <AgentJumpContext.Provider value={onJump}>
        <div className={cn("flex flex-col", !embedded && "min-h-0 flex-1")}>
          <PanelToolbar className="flex-col items-stretch gap-2">
            <RunViewTabs views={RUN_VIEWS} value={view} onChange={(next) => setInspectorPref("agentsView", next)} label="Agents layout" iconOnly />
            <div className="flex flex-wrap items-center gap-1 text-xs tabular-nums">
              {(Object.keys(AGENT_FILTERS) as AgentFilter[]).map((key) => {
                const count = steps.filter(AGENT_FILTERS[key]).length
                if (key !== "all" && count === 0 && filter !== key) return null
                return (
                  <Button
                    key={key}
                    type="button"
                    variant="ghost"
                    size="xs"
                    aria-pressed={filter === key}
                    onClick={() => setFilter(key)}
                    className={cn("capitalize tabular-nums text-muted-foreground", filter === key && "bg-muted text-foreground")}
                  >
                    {key !== "all" && <span aria-hidden className={cn("size-1.5 rounded-full", SEGMENT[FILTER_STATE[key]])} />}
                    {key} {count}
                  </Button>
                )
              })}
              {tokens && <span className="ml-auto text-muted-foreground">{formatTokens(tokens.totalTokens)} tokens</span>}
            </div>
          </PanelToolbar>
          <div className={cn("p-3", embedded ? "max-h-[28rem] overflow-y-auto overscroll-contain" : "min-h-0 flex-1 overflow-y-auto")}>
            {shownEntries.length === 0 ? (
              <Empty>No {filter} agents.</Empty>
            ) : (
              <div className="min-h-0 space-y-3">
                {shownEntries.map(({ key, phases }) => (
                  <RunLayout
                    key={`${filter}:${key}`}
                    phases={phases}
                    view={view}
                    active={phases.some((phase) => phase.steps.some((step) => step.group?.active))}
                    stepRow={LocatableStep}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </AgentJumpContext.Provider>
    </LayoutOptionsContext.Provider>
  )
}

const FILTER_STATE = { running: "running", done: "completed", failed: "failed" } as const

/* Rows shown before the rest fold behind "Show all". */
const AGENT_PEEK = 5

const elapsedOf = (ms: number): string =>
  ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`

/**
 * The agents at a side column's measure: one line each — its state, what it was
 * asked, its clock or its bill — running first. The locate button is the row's
 * own. The full layouts (board, timeline, flowchart) and the state filter are one
 * fold below, because they want the room this column does not have.
 */
export function AgentsOverview({ thread, groups, onJump }: { thread: ThreadState; groups: SubagentGroup[]; onJump: (id: string) => void }) {
  const [all, setAll] = React.useState(false)
  const running = groups.filter((group) => group.active)
  const now = useNow(running.length > 0)
  /* Running first, then the newest: the order a reader scans for "who is out". */
  const ordered = React.useMemo(
    () => [...groups].sort((a, b) => Number(b.active) - Number(a.active) || b.head.startedAt - a.head.startedAt),
    [groups]
  )
  const shown = all ? ordered : ordered.slice(0, AGENT_PEEK)
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <ul className="flex min-w-0 flex-col">
        {shown.map((group) => {
          const state = stepStateOf(group)
          const label = subagentLabel(group.head)
          const title = label.task.split("\n")[0].trim() || label.name || "Agent"
          const usage = group.head.kind === "subagent" ? group.head.usage : null
          return (
            <li key={group.id} className="group/agent flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-xs leading-4 hover:bg-muted/60" title={label.task}>
              <span aria-label={state} className="grid size-4 shrink-0 place-items-center">
                {group.active ? (
                  <Spinner aria-hidden className="size-3 text-primary" />
                ) : (
                  <span aria-hidden className={cn("size-1.5 rounded-full", SEGMENT[state])} />
                )}
              </span>
              <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                {label.name && label.name !== title && (
                  <span className="max-w-[40%] shrink-0 truncate font-mono text-muted-foreground">{label.name}</span>
                )}
                <span className={cn("min-w-0 truncate", group.active ? "font-medium text-foreground" : "text-foreground/80")}>{title}</span>
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {group.active ? elapsedOf(now - group.head.startedAt) : usage ? formatTokens(usage.totalTokens) : state === "completed" ? "" : state}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => onJump(group.id)}
                className="-me-1 size-5 shrink-0 opacity-0 group-hover/agent:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                title="Show in the transcript"
                aria-label={`Show ${title} in the transcript`}
              >
                <LocateIcon aria-hidden className="size-3" />
              </Button>
            </li>
          )
        })}
      </ul>
      {ordered.length > AGENT_PEEK && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll((value) => !value)}
          className="inline-flex self-start items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          {all ? <ChevronUpIcon className="size-3" /> : <ChevronDownIcon className="size-3" />}
          {all ? "Show less" : `Show all ${ordered.length}`}
        </button>
      )}
      {hasEarlier(thread) && (
        <p className="px-1.5 text-xs text-muted-foreground">Agents from further back are listed once you scroll to them.</p>
      )}
      <Collapsible className="mt-1 border-t pt-1">
        <CollapsibleTrigger className="group/layouts flex w-full items-center gap-1 rounded-sm px-1.5 py-1 text-start text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
          <ChevronRightIcon aria-hidden className="size-3 transition-transform group-data-[panel-open]/layouts:rotate-90 motion-reduce:transition-none" />
          Layouts and filters
        </CollapsibleTrigger>
        <CollapsibleContent className="-mx-3 pt-1">
          <AgentsTab thread={thread} groups={groups} onJump={onJump} embedded />
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
