import * as React from "react"
import { Link } from "react-router"
import { format } from "date-fns"
import { BotMessageSquareIcon, BugPlayIcon, CalendarIcon, FlaskConicalIcon, Trash2Icon, CheckIcon, ChevronRightIcon, CircleAlertIcon, ClockIcon, GlobeIcon, Loader2Icon, PhoneIcon, SendIcon, SparklesIcon, WrenchIcon, XIcon, RotateCcwIcon, SquareIcon, TimerResetIcon, TriangleAlertIcon } from "lucide-react"
import { toast } from "@/lib/toast"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { Badge } from "@/components/ui/badge"
import { Button } from "./ui-compat"
import { Calendar } from "@/components/ui/calendar"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui-compat"
import { Input } from "@/components/ui/input"
import { Kbd } from "@/components/ui/kbd"
import { Label } from "@/components/ui/label"
import { Popover, PopoverContent, PopoverTrigger } from "./ui-compat"
import { Switch } from "@/components/ui/switch"
import { Checkbox } from "@/components/ui/checkbox"
import { Textarea } from "@/components/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "./ui-compat"
import { CodeBlock, CodeEditor } from "./CodeEditor"
import { useScopeEnv, type ExprScope, type JsonSchema } from "./completion"
import { SchemaValueEditor } from "./schema-form"
import { HandlersEditor, OnFailureEditor } from "./HandlersEditor"
import { SectionsEditor } from "./SectionsEditor"
import { useFeature } from "@/lib/queries/surfaces"
import { fmtTime, triggerCardId } from "./node-meta"
import { fmtDuration } from "./readable"

const live = (status: string) => status === "running" || status === "waiting"
import { useDeleteSimulationRun, useInstanceAction, useInstanceSchedule, useScenarioFromRun, useScheduleAction, useSimulationRuns, useWorkflowInstance, useWorkflowInstances } from "./hooks"
import { workflowsApi, type InstanceDetail, type InstanceRow, type SimulationRunSummary, type NodeTypeInfo, type ScenarioSaved, type ScheduleJob, type ValidationIssue, type WorkflowDefinition, type WorkflowDetail } from "./workflows-api"
import { SavedScenarioReport } from "./SimulationPath"
import { useWorkflowsMeta } from "./meta"
import { useWorkflowEditor } from "./editor-context"
import { fmtStepTime, stepOutcome, type SimulationReview } from "./simulation"
import { cn } from "@/lib/utils"
import { fieldClass, quietButtonClass, textButtonClass } from "./styles"
import { WfSelect } from "./wf-select"

export function PanelSection({ title, hint, action, children }: { title: string; hint?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    // One rhythm for every sheet section: 16px inset, 4px title to hint, 12px header to body.
    <section className="wf-section grid min-w-0 gap-3 p-4">
      <div className="grid min-w-0 gap-1">
        <div className="flex min-h-6 items-center gap-2">
          <h3 className="text-[13px] leading-5 font-semibold tracking-tight text-[var(--wf-ink)]">{title}</h3>
          {action ? <span className="ml-auto">{action}</span> : null}
        </div>
        {hint ? <p className="text-[12px] leading-[1.5] text-pretty text-[var(--wf-ink-3)] [overflow-wrap:anywhere]">{hint}</p> : null}
      </div>
      {children}
    </section>
  )
}

// ─── Overview (nothing selected) ─────────────────────────────────────────────

/** Validation issues, errors first; one with a step or trigger selects it on the canvas when clicked. */
export function IssueList({ issues, onSelectNode }: { issues: ValidationIssue[]; onSelectNode: (id: string) => void }) {
  const errors = issues.filter((i) => i.level === "error")
  const warnings = issues.filter((i) => i.level === "warning")
  return (
    <ul className="grid gap-1">
      {[...errors, ...warnings].map((i, n) => (
        <li key={n}>
          <Button
            type="button"
            variant="ghost"
            disabled={!i.nodeId && !i.triggerId}
            onClick={() => {
              const id = i.nodeId ?? (i.triggerId ? triggerCardId(i.triggerId) : undefined)
              if (id) onSelectNode(id)
            }}
            className="h-auto w-full items-start justify-start gap-2 px-2 py-1.5 text-left text-[13px] font-normal whitespace-normal hover:bg-[var(--wf-panel-2)] disabled:opacity-100 dark:hover:bg-[var(--wf-panel-2)]"
          >
            {i.level === "error" ? (
              <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-[var(--wf-bad)]" />
            ) : (
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-[var(--wf-warn)]" />
            )}
            <span className="text-[var(--wf-ink-2)]">{i.message}</span>
          </Button>
        </li>
      ))}
    </ul>
  )
}

export function OverviewPanel({ issues, onSelectNode, nodeCount }: { issues: ValidationIssue[]; onSelectNode: (id: string) => void; nodeCount: number }) {
  return (
    <div>
      <PanelSection title="Checks">
        {issues.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-[var(--wf-ok)]">
            <span className="size-1.5 rounded-full bg-current" /> Ready to publish
          </p>
        ) : (
          <IssueList issues={issues} onSelectNode={onSelectNode} />
        )}
      </PanelSection>
      <PanelSection title="Getting around">
        <ul className="grid gap-2 text-[13px] text-[var(--wf-ink-2)]">
          <li>
            <b className="font-medium text-[var(--wf-ink)]">Triggers</b> come first: they start runs. Add one from the same picker, and drag from its card to the step runs start at.
          </li>
          <li>
            <b className="font-medium text-[var(--wf-ink)]">Add a step</b>: double-click or right-click the canvas, press <Kbd>⌘K</Kbd>, or drag from a port onto empty canvas. <Kbd>⌘C</Kbd> / <Kbd>⌘V</Kbd> copy and paste a step.
          </li>
          <li>
            <b className="font-medium text-[var(--wf-ink)]">Connect</b>: drag from a port on a step's outgoing edge to another step. One link per port.
          </li>
          <li>
            <b className="font-medium text-[var(--wf-ink)]">Expressions</b>: switch a field to <span className="wf-mono text-[var(--wf-accent)]">expr</span> to compute it from state, settings or an earlier step.
          </li>
          <li>
            <b className="font-medium text-[var(--wf-ink)]">Save</b> <Kbd>⌘S</Kbd> keeps the draft; <b className="font-medium text-[var(--wf-ink)]">Publish</b> makes it the version new runs use.
          </li>
        </ul>
        <p className="wf-mono text-[11px] text-[var(--wf-ink-3)]">{nodeCount} steps</p>
      </PanelSection>
    </div>
  )
}

// ─── Workflow settings ───────────────────────────────────────────────────────

const FREE_OBJECT: JsonSchema = { type: "object", additionalProperties: true }
const SCHEMA_OF_SCHEMA: JsonSchema = { "x-kind": "schema" }
const SCHEDULE_SCOPE: ExprScope = { kind: "schedule" }
const INTERRUPT_SCOPE: ExprScope = { kind: "interrupt" }

function interruptScope(i: unknown): ExprScope {
  return { kind: "interrupt", event: i && typeof i === "object" ? (i as Record<string, unknown>).event : undefined }
}

export function SettingsPanel({
  definition,
  settings,
  onDefinition,
  onSettings,
  functions,
  nodeInfo,
}: {
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  onDefinition: (d: WorkflowDefinition) => void
  onSettings: (s: Record<string, unknown>) => void
  functions: string[]
  nodeInfo: Map<string, NodeTypeInfo>
}) {
  const settingsEnv = useScopeEnv(SCHEDULE_SCOPE)
  // An older server drops `sections` on save, so the editor is offered only where they persist.
  const sectionsOn = useFeature("signalSections")
  return (
    <div>
      <PanelSection
        title="Settings"
        hint={
          definition.settingsSchema
            ? "Values every expression can read as settings.*, in the shape the settings schema asks for (checked at publish)."
            : "Values every expression can read as settings.*: thresholds, calendars, cadence tables, operation names. Change behaviour here without touching the graph."
        }
      >
        <SchemaValueEditor
          schema={(definition.settingsSchema as JsonSchema | null | undefined) ?? FREE_OBJECT}
          sourceLabel={definition.settingsSchema ? "settings schema" : undefined}
          fixed
          noWholeExpr
          value={settings}
          env={settingsEnv}
          minLines={12}
          onChange={(v) => onSettings(v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {})}
        />
      </PanelSection>
      <PanelSection title="Settings schema" hint="Optional JSON Schema for the settings above: publish refuses settings that do not match, and the form follows it.">
        <SchemaValueEditor
          schema={SCHEMA_OF_SCHEMA}
          fixed
          noWholeExpr
          value={definition.settingsSchema ?? undefined}
          env={settingsEnv}
          minLines={4}
          onChange={(v) => onDefinition({ ...definition, settingsSchema: v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length ? (v as Record<string, unknown>) : undefined })}
        />
      </PanelSection>
      {sectionsOn ? (
        <PanelSection title="Sections" hint="Named parts of the signal. Each step is put in one from its inspector; the canvas frames them, and a frame's title or the Sections menu focuses one.">
          <SectionsEditor definition={definition} onDefinition={onDefinition} />
        </PanelSection>
      ) : null}
      <PanelSection title="When a run fails" hint="Quick steps that run once when a run of this workflow fails: notify someone, log it in the CRM. They see the run's state and error.">
        <OnFailureEditor definition={definition} nodeInfo={nodeInfo} onDefinition={onDefinition} />
      </PanelSection>
      <PanelSection title="Run age limit" hint="Fail runs still parked after this many days (a wait nobody will answer). Empty: no limit.">
        <Input
          type="number"
          min={1}
          inputMode="numeric"
          aria-label="Maximum run age in days"
          className={cn(fieldClass, "max-w-40 tabular-nums")}
          placeholder="No limit"
          value={definition.maxAgeDays ?? ""}
          onChange={(e) => {
            const n = Number(e.target.value)
            onDefinition({ ...definition, maxAgeDays: e.target.value === "" || !Number.isFinite(n) || n <= 0 ? undefined : Math.floor(n) })
          }}
        />
      </PanelSection>
      <PanelSection title="Expression reference">
        <p className="text-xs text-[var(--wf-ink-3)]">
          Scope: <span className="wf-mono">input state settings nodes.&lt;id&gt; last event subject instance</span>. A value starting with <span className="wf-mono">=</span> is an expression;{" "}
          <span className="wf-mono">{"{{ }}"}</span> inside text is a template.
        </p>
        <div className="flex flex-wrap gap-1">
          {functions.map((f) => (
            <Badge key={f} variant="secondary" className="wf-mono rounded bg-[var(--wf-panel-2)] px-1.5 text-[10.5px] font-normal text-[var(--wf-ink-2)]">
              {f}()
            </Badge>
          ))}
        </div>
      </PanelSection>
    </div>
  )
}

// ─── Events: handlers and interrupts ─────────────────────────────────────────

/**
 * What a run does when an event reaches it, outside the main flow: handlers run
 * quick steps beside it, interrupts cancel it or move it to a step. `focus` is
 * the handler opened from its card on the canvas.
 */
export function EventsPanel({
  definition,
  onDefinition,
  nodeInfo,
  focus,
}: {
  definition: WorkflowDefinition
  onDefinition: (d: WorkflowDefinition) => void
  nodeInfo: Map<string, NodeTypeInfo>
  focus?: string | null
}) {
  const schemas = useWorkflowsMeta().data?.schemas
  const interruptsEnv = useScopeEnv(INTERRUPT_SCOPE)
  return (
    <div>
      <PanelSection title="How events work">
        <ul className="grid gap-1.5 text-xs leading-relaxed text-[var(--wf-ink-2)]">
          <li>
            An event reaches a run when an agent reports one (<span className="wf-mono">agent.&lt;name&gt;</span>), a Raise step sends one, or the system emits one for the run's subject (a call ends, the
            contact opts out).
          </li>
          <li>
            <b className="font-medium text-[var(--wf-ink)]">Handlers</b> run their quick steps right away, beside the main flow: the run stays on the step it is on. They cannot wait, and their writes
            land in state.
          </li>
          <li>
            <b className="font-medium text-[var(--wf-ink)]">Interrupts</b> stop the current step: <span className="wf-mono">cancel</span> ends the run, <span className="wf-mono">goto</span> moves it
            to another step.
          </li>
          <li>Both can be limited with a condition on the event (Only when). On the canvas they sit above the graph, linked to the steps they touch.</li>
        </ul>
      </PanelSection>
      <PanelSection title="Handlers" hint="Quick steps that run when an event reaches the run, e.g. plan a follow-up when the agent reports one.">
        <HandlersEditor definition={definition} nodeInfo={nodeInfo} onDefinition={onDefinition} focusId={focus} />
      </PanelSection>
      <PanelSection title="Interrupts" hint="Events for the run's subject that cancel the run or move it to a step.">
        <SchemaValueEditor
          schema={schemas?.interrupts}
          noWholeExpr
          value={definition.interrupts ?? []}
          env={interruptsEnv}
          minLines={4}
          itemScope={interruptScope}
          onChange={(v) => onDefinition({ ...definition, interrupts: Array.isArray(v) && v.length ? (v as WorkflowDefinition["interrupts"]) : undefined })}
        />
      </PanelSection>
    </div>
  )
}

// ─── Versions ────────────────────────────────────────────────────────────────

export function VersionsPanel({ data, onRestore }: { data: WorkflowDetail; onRestore: (versionId: string, version: number) => void }) {
  const wf = data.workflow
  return (
    <PanelSection title="Versions" hint="Publishing freezes the draft as a version. Running instances keep the version they started on.">
      {data.versions.length === 0 ? <p className="text-sm text-[var(--wf-ink-3)]">Not published yet.</p> : null}
      <ol className="relative grid gap-0 border-l border-[var(--wf-line)] pl-4">
        {data.versions.map((v) => (
          <li key={v.id} className="relative py-2">
            <span className={cn("absolute top-3.5 -left-[21px] size-2.5 rounded-full border-2 border-[var(--wf-panel)]", v.id === wf.activeVersionId ? "bg-[var(--wf-accent)]" : "bg-[var(--wf-line-strong)]")} />
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold">v{v.version}</span>
              {v.id === wf.activeVersionId ? <Badge variant="outline" className="wf-pill" data-status="active">live</Badge> : null}
              <Button type="button" variant="outline" size="xs" className="ml-auto h-7 px-2" onClick={() => onRestore(v.id, v.version)}>
                <RotateCcwIcon className="size-3" /> Restore to draft
              </Button>
            </div>
            <div className="text-xs text-[var(--wf-ink-3)]">{new Date(v.createdAt).toLocaleString()}</div>
            {v.note ? <div className="text-xs text-[var(--wf-ink-2)]">{v.note}</div> : null}
          </li>
        ))}
      </ol>
    </PanelSection>
  )
}

// ─── Runs ────────────────────────────────────────────────────────────────────

/** A labelled JSON value, folded unless `open`; the editor scrolls rather than cutting it. */
function PayloadFold({ label, value, open }: { label: string; value: unknown; open?: boolean }) {
  return (
    <Collapsible defaultOpen={open} className="rounded-md border border-[var(--wf-line)] px-2 py-1">
      <CollapsibleTrigger className="group flex w-full items-center gap-1 text-start text-xs text-[var(--wf-ink-2)]">
        <ChevronRightIcon className="size-3 transition-transform group-data-[panel-open]:rotate-90" /> {label}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <CodeEditor value={JSON.stringify(value ?? null, null, 2)} readOnly wrap minLines={1} maxHeight={420} className="mt-1" />
      </CollapsibleContent>
    </Collapsible>
  )
}

const SIMULATIONS = "simulation"
const RUN_FILTERS = [
  { value: "running,waiting", label: "Live", name: "Live runs" },
  { value: "failed", label: "Failed", name: "Failed runs" },
  { value: "completed", label: "Done", name: "Finished runs" },
  { value: "", label: "All", name: "All runs and simulations" },
  { value: SIMULATIONS, label: "Sims", name: "Simulations" },
]
const ALL_RUNS = "all"

/** A run of the published versions or a kept simulation, in one list ordered by when it last moved. */
type RunListRow = { kind: "run"; at: number; run: InstanceRow } | { kind: "simulation"; at: number; sim: SimulationRunSummary }

/** The mark every simulation wears in a list of runs: nothing in it really ran. */
function SimulationFlag() {
  return (
    <Badge variant="outline" className="h-5 shrink-0 gap-1 rounded-full border-[color-mix(in_oklch,var(--wf-cat-flow)_40%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--wf-cat-flow)]">
      <FlaskConicalIcon className="size-3" aria-hidden /> Simulation
    </Badge>
  )
}

export function RunsPanel({
  workflowId,
  inspected,
  onInspect,
  onOpenScenario,
  onOpenSimulation,
}: {
  workflowId: string
  inspected: string | null
  onInspect: (id: string | null) => void
  /** Opens a saved scenario in the Simulate panel's Scenarios mode. */
  onOpenScenario?: (scenarioId: string) => void
  /** Opens a kept simulation run in the Simulate panel, to read it or confirm its steps on the canvas. */
  onOpenSimulation?: (runId: string) => void
}) {
  const fromRun = useFeature("signalScenarioFromRun")
  const keepsSimulations = useFeature("signalSimulationRuns")
  const [status, setStatus] = React.useState("running,waiting")
  const [subject, setSubject] = React.useState("")
  const deferredSubject = React.useDeferredValue(subject)
  const simulationsOnly = status === SIMULATIONS
  const withSimulations = keepsSimulations && (simulationsOnly || status === "")
  const { data, isLoading } = useWorkflowInstances(simulationsOnly ? undefined : workflowId, { status, subject: deferredSubject })
  const simulations = useSimulationRuns(withSimulations ? workflowId : undefined)
  const deleteSimulation = useDeleteSimulationRun(workflowId)
  const detail = useWorkflowInstance(inspected)
  const action = useInstanceAction()
  const needle = deferredSubject.trim().toLowerCase()
  const rows: RunListRow[] = [
    ...(simulationsOnly ? [] : (data?.instances ?? [])).map((run): RunListRow => ({ kind: "run", at: run.updatedAt, run })),
    // A simulation has no subject; the filter reads its scenario's name instead.
    ...(withSimulations ? (simulations.data ?? []) : []).filter((sim) => !needle || sim.scenarioName.toLowerCase().includes(needle)).map((sim): RunListRow => ({ kind: "simulation", at: sim.createdAt, sim })),
  ].sort((a, b) => b.at - a.at)
  const loading = isLoading || (withSimulations && simulations.isLoading)
  // Step ids said as the draft names them; a step a newer draft dropped keeps its id.
  const { definition } = useWorkflowEditor()
  const stepName = (id: string) => definition?.nodes.find((n) => n.id === id)?.name ?? id

  if (inspected && detail.data) {
    const d = detail.data
    return (
      <div>
        <PanelSection
          title="Run"
          action={
            <Button type="button" variant="ghost" size="xs" className={textButtonClass} onClick={() => onInspect(null)}>
              ← All runs
            </Button>
          }
        >
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">
              {d.instance.subjectType} {d.instance.subjectId}
            </span>
            <Badge variant="outline" className="wf-pill" data-status={d.instance.status}>
              {d.instance.status}
            </Badge>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-[var(--wf-ink-3)]">Started</dt>
            <dd>{new Date(d.instance.createdAt).toLocaleString()}</dd>
            <dt className="text-[var(--wf-ink-3)]">{live(d.instance.status) ? "Last activity" : "Ended"}</dt>
            <dd>{new Date(d.instance.updatedAt).toLocaleString()}</dd>
            <dt className="text-[var(--wf-ink-3)]">{live(d.instance.status) ? "Running for" : "Took"}</dt>
            <dd>{fmtDuration((live(d.instance.status) ? Date.now() : d.instance.updatedAt) - d.instance.createdAt)}</dd>
            <dt className="text-[var(--wf-ink-3)]">At</dt>
            <dd className="wf-mono">{d.instance.currentNode ?? "—"}</dd>
            {d.instance.waitKind ? (
              <>
                <dt className="text-[var(--wf-ink-3)]">Waiting</dt>
                <dd>
                  {d.instance.waitKind}
                  {d.instance.resource ? ` · ${d.instance.resource}` : ""}
                  {d.instance.nextRunAt ? ` · ${fmtTime(d.instance.nextRunAt)}` : ""}
                </dd>
              </>
            ) : null}
            {d.held.length ? (
              <>
                <dt className="text-[var(--wf-ink-3)]">Holding</dt>
                <dd className="wf-mono">{d.held.join(", ")}</dd>
              </>
            ) : null}
            {d.instance.error ? (
              <>
                <dt className="text-[var(--wf-ink-3)]">Error</dt>
                <dd className="text-[var(--wf-bad)]">{d.instance.error}</dd>
              </>
            ) : null}
          </dl>
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => action.mutate({ instanceId: inspected, action: "wake" })} disabled={d.instance.status !== "waiting"}>
              <TimerResetIcon className="size-3.5" /> Wake now
            </Button>
            <Button type="button" variant="outline" size="sm" className="hover:text-[var(--wf-bad)]" onClick={() => action.mutate({ instanceId: inspected, action: "cancel" })} disabled={!["running", "waiting"].includes(d.instance.status)}>
              <SquareIcon className="size-3.5" /> Cancel
            </Button>
          </div>
        </PanelSection>
        {fromRun ? <RunToScenario key={inspected} detail={d} onOpen={onOpenScenario} /> : null}
        {d.calls.length ? (
          <PanelSection title="Calls">
            {d.calls.map((c) => (
              <div key={c.id} className="grid gap-1">
                <div className="flex items-center gap-2 text-[13px]">
                  <PhoneIcon className="size-3.5 text-[var(--wf-ink-3)]" />
                  <span className="text-xs text-[var(--wf-ink-3)]">{fmtTime(c.createdAt)}</span>
                  <span className="wf-mono text-xs">{c.number}</span>
                  <Badge variant="outline" className="wf-pill ml-auto" data-status={c.bucket === "answered" ? "active" : c.bucket ? "paused" : "running"}>
                    {(c.bucket ?? c.status).replace(/_/g, " ")}
                  </Badge>
                  <Button asChild variant="link" size="xs" className="h-auto p-0 font-normal text-[var(--wf-accent)]">
                    <Link to={`/session/${encodeURIComponent(c.sessionId)}`}>Transcript</Link>
                  </Button>
                </div>
                {c.outcome != null ? <PayloadFold label="Outcome" value={c.outcome} /> : null}
              </div>
            ))}
          </PanelSection>
        ) : null}
        <SchedulePanel instanceId={inspected} live={["running", "waiting"].includes(d.instance.status)} />
        <PanelSection title="Payload" hint="What the run started with and everything it produced, in full.">
          <PayloadFold label="Input" value={d.instance.context.input ?? null} open />
          {d.instance.context.event != null ? <PayloadFold label="Event (last received)" value={d.instance.context.event} /> : null}
          <PayloadFold label="State" value={d.instance.state} open />
          <PayloadFold label={`Step outputs · ${Object.keys((d.instance.context.outputs as Record<string, unknown> | undefined) ?? {}).length}`} value={d.instance.context.outputs ?? {}} />
          {d.instance.wait ? <PayloadFold label="Wait" value={d.instance.wait} /> : null}
          {"result" in d.instance.context ? <PayloadFold label="Result" value={d.instance.context.result ?? null} open /> : null}
          {d.instance.context.response !== undefined ? <PayloadFold label="Response" value={d.instance.context.response} /> : null}
        </PanelSection>
        <PanelSection title={`Timeline · ${d.events.length}`} hint="Open an event for its full data. Outputs over 4 KB are cut in the timeline; Step outputs holds each step's latest output in full.">
          <ol className="grid gap-0">
            {d.events.map((e, idx) => {
              const bad = e.type.includes("error") || e.type === "failed"
              // A step's finish says how long it took, measured from its node.start.
              let took: string | null = null
              if (e.nodeId && (e.type === "node.done" || e.type === "node.error" || e.type === "node.end")) {
                for (let j = idx - 1; j >= 0; j--) {
                  const s = d.events[j]
                  if (s.nodeId === e.nodeId && s.type === "node.start") {
                    took = fmtDuration(e.at - s.at)
                    break
                  }
                  if (s.nodeId === e.nodeId && (s.type === "node.done" || s.type === "node.error")) break
                }
              }
              const head = (
                <>
                  <span className="wf-mono text-[var(--wf-ink-3)]" title={`+${fmtDuration(e.at - d.instance.createdAt)} from the start`}>{new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate">
                      <span className={cn("font-medium", bad ? "text-[var(--wf-bad)]" : undefined)}>{e.type}</span>
                      {e.nodeId ? <span className="text-[var(--wf-ink-3)]" title={e.nodeId}> {stepName(e.nodeId)}</span> : null}
                    </span>
                    {took ? <span className="ml-auto shrink-0 rounded bg-[var(--wf-panel-2)] px-1 wf-mono text-[10px] text-[var(--wf-ink-3)]">{took}</span> : null}
                  </span>
                </>
              )
              return (
                <li key={e.id} className="border-b border-dashed border-[var(--wf-line)] py-1.5 text-xs last:border-0">
                  {e.data == null ? (
                    <div className="grid grid-cols-[64px_1fr] gap-2">{head}</div>
                  ) : (
                    <Collapsible>
                      <CollapsibleTrigger className="grid w-full grid-cols-[64px_1fr] gap-2 text-start">{head}</CollapsibleTrigger>
                      <CollapsibleContent className="pt-1.5">
                        <span className="mb-1 block text-[11px] text-[var(--wf-ink-3)]">{new Date(e.at).toLocaleString()}</span>
                        <CodeEditor value={JSON.stringify(e.data, null, 2)} readOnly wrap minLines={1} maxHeight={360} />
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                </li>
              )
            })}
          </ol>
        </PanelSection>
      </div>
    )
  }

  return (
    <PanelSection title="Runs" hint={keepsSimulations ? "Instances of the published versions, and the simulations you ran, flagged. Select one to trace it on the canvas." : "Instances of the published versions. Select one to trace it on the canvas."}>
      {/* "All" is the empty filter, which ToggleGroup reads as nothing selected, so it gets its own value. */}
      <ToggleGroup
        type="single"
        aria-label="Run status"
        value={status || ALL_RUNS}
        onValueChange={(v) => v && setStatus(v === ALL_RUNS ? "" : v)}
        spacing={1}
        className="w-full rounded-lg bg-[var(--wf-panel-2)] p-1"
      >
        {RUN_FILTERS.filter((f) => f.value !== SIMULATIONS || keepsSimulations).map((f) => (
          <ToggleGroupItem
            key={f.label}
            value={f.value || ALL_RUNS}
            aria-label={f.name}
            className="h-auto flex-1 px-2 py-1 text-xs text-[var(--wf-ink-3)] hover:bg-transparent hover:text-[var(--wf-ink)] data-[state=on]:bg-[var(--wf-panel)] data-[state=on]:text-[var(--wf-ink)] data-[state=on]:shadow-sm"
          >
            {f.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <Input
        className={cn(fieldClass, "h-8")}
        placeholder={simulationsOnly ? "Filter by scenario name" : keepsSimulations ? "Filter by subject id or scenario" : "Filter by subject id"}
        value={subject}
        onChange={(e) => setSubject(e.target.value)}
      />
      {loading ? <Loader2Icon className="size-4 animate-spin text-[var(--wf-ink-3)]" /> : null}
      <ul className="grid gap-1">
        {rows.map((row) => {
          if (row.kind === "simulation") return <SimulationRow key={row.sim.id} sim={row.sim} onOpen={onOpenSimulation} onDelete={(id) => deleteSimulation.mutate(id)} deleting={deleteSimulation.isPending} />
          const i = row.run
          return (
          <li key={i.id}>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onInspect(i.id)}
              className="grid h-auto w-full justify-stretch gap-0.5 border border-transparent px-2.5 py-2 text-left font-normal hover:border-[var(--wf-line)] hover:bg-[var(--wf-panel-2)] dark:hover:bg-[var(--wf-panel-2)]"
            >
              <span className="flex items-center gap-2">
                <span className="truncate text-[13px] font-medium">
                  {i.subjectType} {i.subjectId}
                </span>
                <Badge variant="outline" className="wf-pill ml-auto" data-status={i.status}>
                  {i.status}
                </Badge>
              </span>
              <span className="flex items-center gap-1.5 text-xs text-[var(--wf-ink-3)]">
                <ClockIcon className="size-3 shrink-0" />
                <span title={new Date(i.createdAt).toLocaleString()}>{fmtTime(i.createdAt)}</span>
                <span className="opacity-60">·</span>
                <span title={live(i.status) ? "Running for" : "Took"}>{live(i.status) ? `${fmtDuration(Date.now() - i.createdAt)} so far` : fmtDuration(i.updatedAt - i.createdAt)}</span>
              </span>
              <span className="truncate text-xs text-[var(--wf-ink-3)]">
                <span className="wf-mono">{i.currentNode ?? "—"}</span>
                {i.waitKind ? ` · ${i.waitKind}` : ""}
                {i.nextRunAt ? ` · next ${fmtTime(i.nextRunAt)}` : ""}
              </span>
              {i.error ? <span className="truncate text-xs text-[var(--wf-bad)]">{i.error}</span> : null}
            </Button>
          </li>
          )
        })}
      </ul>
      {!loading && rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-[var(--wf-ink-3)]">{simulationsOnly ? "No simulations yet. Run one from the Simulate panel and it is kept here." : "No runs here."}</p>
      ) : null}
    </PanelSection>
  )
}

/** A kept simulation in the list of runs: flagged, opened in the Simulate panel, removable. */
function SimulationRow({ sim, onOpen, onDelete, deleting }: { sim: SimulationRunSummary; onOpen?: (runId: string) => void; onDelete: (runId: string) => void; deleting: boolean }) {
  const title = sim.scenarioName || "Ad-hoc run"
  return (
    <li className="group relative">
      <Button
        type="button"
        variant="ghost"
        disabled={!onOpen}
        onClick={() => onOpen?.(sim.id)}
        className="grid h-auto w-full justify-stretch gap-0.5 border border-transparent px-2.5 py-2 pr-9 text-left font-normal hover:border-[var(--wf-line)] hover:bg-[var(--wf-panel-2)] dark:hover:bg-[var(--wf-panel-2)]"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-[13px] font-medium">{title}</span>
          <SimulationFlag />
        </span>
        <span className="flex items-center gap-1.5 text-xs text-[var(--wf-ink-3)]">
          <ClockIcon className="size-3 shrink-0" />
          <span title={new Date(sim.createdAt).toLocaleString()}>{fmtTime(sim.createdAt)}</span>
          <span className="opacity-60">·</span>
          <span>{sim.stepCount} {sim.stepCount === 1 ? "step" : "steps"}</span>
          <Badge variant="outline" className="wf-pill ml-auto" data-status={sim.status}>
            {sim.status.replace(/_/g, " ")}
          </Badge>
        </span>
        {sim.error ? <span className="truncate text-xs text-[var(--wf-bad)]">{sim.error}</span> : null}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={`Delete simulation ${title}`}
        disabled={deleting}
        onClick={() => onDelete(sim.id)}
        className={cn(quietButtonClass, "absolute top-2 right-1.5 size-6 rounded opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100")}
      >
        <Trash2Icon className="size-3.5" />
      </Button>
    </li>
  )
}

/**
 * "Create a simulation from this run": the run (and every run below it) saved
 * as a scenario of its signal (server fromRun.ts). Its tool, HTTP,
 * classification and reply steps give back what they really gave, its waits
 * get what they got, and the other steps run, so the scenario checks the logic
 * between them. The server replays it on the version the run ran.
 */
function RunToScenario({ detail, onOpen }: { detail: InstanceDetail; onOpen?: (scenarioId: string) => void }) {
  const inst = detail.instance
  const ended = inst.status === "completed" || inst.status === "failed"
  const [name, setName] = React.useState(() => `Run ${inst.subjectType} ${inst.subjectId} (${format(new Date(inst.createdAt), "yyyy-MM-dd HH:mm")})`)
  const [description, setDescription] = React.useState("")
  const [expect, setExpect] = React.useState(true)
  const [saved, setSaved] = React.useState<ScenarioSaved | null>(null)
  const [failure, setFailure] = React.useState<string | null>(null)
  const save = useScenarioFromRun()
  const submit = () => {
    setFailure(null)
    save.mutate(
      { runId: inst.id, name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}), expect: expect && ended },
      {
        onSuccess: (res) => {
          setSaved(res)
          if (res.reproduces) toast.success(`Saved "${res.simulation.name}": it replays this run`)
          else toast.warning(`Saved "${res.simulation.name}", but it does not replay the same path`)
        },
        onError: (err) => setFailure(err.message),
      },
    )
  }

  return (
    <PanelSection title="Create a simulation from this run" hint="Saves this run as a scenario: its tools, requests, classifications and agent replies give back what they really gave (nothing is called), its waits get what they got, and the other steps run.">
      <Label className="grid gap-1 text-xs leading-normal font-normal text-[var(--wf-ink-3)]">
        Name
        <Input className={cn(fieldClass, "h-8 px-2 text-xs text-[var(--wf-ink)] md:text-xs")} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
      </Label>
      <Label className="grid gap-1 text-xs leading-normal font-normal text-[var(--wf-ink-3)]">
        Description (optional)
        <Textarea className={cn(fieldClass, "min-h-12 text-xs text-[var(--wf-ink)] md:text-xs")} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} />
      </Label>
      <label className={cn("flex items-start gap-2 text-xs text-[var(--wf-ink-2)]", !ended && "opacity-60")}>
        <Checkbox checked={expect && ended} disabled={!ended} onCheckedChange={(v) => setExpect(v === true)} className="mt-0.5" />
        <span>
          Check that it ends the same way: status, outcome and the steps it ran
          {!ended ? <span className="block text-[var(--wf-ink-3)]">Only a completed or failed run says how it ends; this one is {inst.status}, so it is compared as far as it got.</span> : null}
        </span>
      </label>
      <Button type="button" size="sm" variant="outline" className="justify-self-start" onClick={submit} disabled={save.isPending || !name.trim()}>
        {save.isPending ? <Loader2Icon className="size-3.5 animate-spin" /> : <FlaskConicalIcon className="size-3.5" />} Create simulation
      </Button>
      {failure ? <p className="text-xs text-[var(--wf-bad)] [overflow-wrap:anywhere]">{failure}</p> : null}
      {saved ? (
        <SavedScenarioReport
          saved={saved}
          same="On the version this run ran, it takes the same path."
          other="On the version this run ran, it takes another path: open it to see where."
          onOpen={onOpen}
        />
      ) : null}
    </PanelSection>
  )
}

// ─── Run schedule ────────────────────────────────────────────────────────────

const SCHEDULE_STATUS_PILL: Record<ScheduleJob["status"], string> = { pending: "waiting", done: "completed", cancelled: "cancelled", failed: "failed" }

function jobReason(job: ScheduleJob): string | null {
  const reason = job.data && typeof job.data === "object" ? (job.data as Record<string, unknown>).reason : null
  return typeof reason === "string" && reason ? reason : null
}

const inAnHour = () => format(new Date(Date.now() + 3_600_000), LOCAL_MINUTE)

function ScheduleRow({ job, instanceId, live }: { job: ScheduleJob; instanceId: string; live: boolean }) {
  const action = useScheduleAction()
  const [editing, setEditing] = React.useState(false)
  const [at, setAt] = React.useState(() => format(new Date(job.at), LOCAL_MINUTE))
  const reason = jobReason(job)
  const pending = job.status === "pending"
  return (
    <li className="grid gap-1 border-b border-dashed border-[var(--wf-line)] py-1.5 text-xs last:border-0">
      <div className="flex items-center gap-2">
        <span className="wf-mono text-[var(--wf-ink-3)]">{fmtTime(job.at)}</span>
        <span className="truncate font-medium">{job.action}</span>
        <span className="text-[var(--wf-ink-3)]">{job.source}</span>
        <Badge variant="outline" className="wf-pill ml-auto" data-status={SCHEDULE_STATUS_PILL[job.status]}>
          {job.status}
        </Badge>
      </div>
      {reason ? <span className="text-[var(--wf-ink-2)]">{reason}</span> : null}
      {job.error ? <span className={job.status === "failed" ? "text-[var(--wf-bad)]" : "text-[var(--wf-ink-3)]"}>{job.error}</span> : null}
      {job.key ? <span className="wf-mono text-[var(--wf-ink-3)]">key {job.key}</span> : null}
      {pending && live ? (
        editing ? (
          <div className="flex items-center gap-2">
            <Input type="datetime-local" aria-label="New time" className={cn(fieldClass, "h-8 px-2 tabular-nums")} value={at} onChange={(e) => setAt(e.target.value)} />
            <Button
              type="button"
              size="xs"
              disabled={!at || action.isPending}
              onClick={() =>
                action.mutate({ kind: "reschedule", instanceId, jobId: job.id, at: new Date(at).toISOString() }, { onSuccess: () => setEditing(false) })
              }
            >
              Save
            </Button>
            <Button type="button" variant="ghost" size="xs" className={textButtonClass} onClick={() => setEditing(false)}>
              Close
            </Button>
          </div>
        ) : (
          <div className="flex gap-2">
            <Button type="button" variant="ghost" size="xs" className={textButtonClass} onClick={() => setEditing(true)}>
              Reschedule
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={cn(textButtonClass, "hover:text-[var(--wf-bad)]")}
              disabled={action.isPending}
              onClick={() => action.mutate({ kind: "cancel", instanceId, jobId: job.id })}
            >
              Cancel
            </Button>
          </div>
        )
      ) : null}
      {job.data != null ? <PayloadFold label="Data" value={job.data} /> : null}
    </li>
  )
}

function AddScheduleJob({ instanceId, onDone }: { instanceId: string; onDone: () => void }) {
  const action = useScheduleAction()
  const [at, setAt] = React.useState(inAnHour)
  const [name, setName] = React.useState("follow_up")
  const [key, setKey] = React.useState("")
  const [reason, setReason] = React.useState("")
  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    action.mutate(
      { kind: "add", instanceId, job: { at: new Date(at).toISOString(), action: name.trim(), key: key.trim() || null, data: reason.trim() ? { reason: reason.trim() } : null } },
      { onSuccess: onDone },
    )
  }
  return (
    <form onSubmit={submit} className="grid gap-2 rounded-md border border-[var(--wf-line)] p-2">
      <Label className="grid gap-1 text-xs font-normal text-[var(--wf-ink-3)]">
        At
        <Input type="datetime-local" required className={cn(fieldClass, "h-8 px-2 tabular-nums")} value={at} onChange={(e) => setAt(e.target.value)} />
      </Label>
      <Label className="grid gap-1 text-xs font-normal text-[var(--wf-ink-3)]">
        Action
        <Input required className={cn(fieldClass, "h-8")} placeholder="follow_up" value={name} onChange={(e) => setName(e.target.value)} />
      </Label>
      <Label className="grid gap-1 text-xs font-normal text-[var(--wf-ink-3)]">
        Key (optional, replaces the pending job with the same key)
        <Input className={cn(fieldClass, "h-8")} value={key} onChange={(e) => setKey(e.target.value)} />
      </Label>
      <Label className="grid gap-1 text-xs font-normal text-[var(--wf-ink-3)]">
        Reason
        <Input className={cn(fieldClass, "h-8")} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Label>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!at || !name.trim() || action.isPending}>
          {action.isPending ? <Loader2Icon className="size-3.5 animate-spin" /> : null} Add job
        </Button>
        <Button type="button" variant="ghost" size="sm" className={textButtonClass} onClick={onDone}>
          Close
        </Button>
      </div>
    </form>
  )
}

/** Timed jobs of a run: pending first (soonest first), then past ones (latest first). */
function SchedulePanel({ instanceId, live }: { instanceId: string; live: boolean }) {
  const { data, isLoading } = useInstanceSchedule(instanceId)
  const [adding, setAdding] = React.useState(false)
  const jobs = data?.jobs ?? []
  const pending = jobs.filter((j) => j.status === "pending").sort((a, b) => a.at - b.at)
  const past = jobs.filter((j) => j.status !== "pending").sort((a, b) => b.at - a.at)
  return (
    <PanelSection
      title={`Schedule · ${pending.length} pending`}
      hint="Timed jobs the run will act on. Jobs you add here are marked source user."
      action={
        live && !adding ? (
          <Button type="button" variant="ghost" size="xs" className={textButtonClass} onClick={() => setAdding(true)}>
            + Add job
          </Button>
        ) : undefined
      }
    >
      {adding ? <AddScheduleJob instanceId={instanceId} onDone={() => setAdding(false)} /> : null}
      {isLoading ? <Loader2Icon className="size-4 animate-spin text-[var(--wf-ink-3)]" /> : null}
      {pending.length ? (
        <ol className="grid gap-0">
          {pending.map((j) => (
            <ScheduleRow key={j.id} job={j} instanceId={instanceId} live={live} />
          ))}
        </ol>
      ) : !isLoading ? (
        <p className="text-xs text-[var(--wf-ink-3)]">Nothing pending.</p>
      ) : null}
      {past.length ? (
        <Collapsible>
          <CollapsibleTrigger className="group flex w-full items-center gap-1 text-start text-xs text-[var(--wf-ink-2)]">
            <ChevronRightIcon className="size-3 transition-transform group-data-[panel-open]:rotate-90" /> Past jobs · {past.length}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ol className="mt-1 grid gap-0">
              {past.map((j) => (
                <ScheduleRow key={j.id} job={j} instanceId={instanceId} live={live} />
              ))}
            </ol>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </PanelSection>
  )
}

// ─── Simulate ────────────────────────────────────────────────────────────────

export const LOCAL_MINUTE = "yyyy-MM-dd'T'HH:mm"

/** A local date and time as "YYYY-MM-DDTHH:mm": a calendar for the day and a time field. */
export function StartPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const at = new Date(value)
  const valid = !Number.isNaN(at.getTime())
  const time = valid ? format(at, "HH:mm") : "09:00"
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" className={cn(fieldClass, "h-8 w-full justify-start gap-1.5 px-2 font-normal text-[var(--wf-ink)]")}>
          <CalendarIcon className="size-3.5 text-[var(--wf-ink-3)]" />
          <span className="truncate tabular-nums">{valid ? format(at, "MMM d, yyyy HH:mm") : "Pick a start"}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent className="wf-scope w-auto p-0" align="start">
        <Calendar
          mode="single"
          selected={valid ? at : undefined}
          defaultMonth={valid ? at : undefined}
          onSelect={(day) => day && onChange(`${format(day, "yyyy-MM-dd")}T${time}`)}
        />
        <div className="flex items-center gap-2 border-t border-[var(--wf-line)] p-3">
          <Label htmlFor="sim-start-time" className="text-xs font-normal text-[var(--wf-ink-3)]">
            Time
          </Label>
          <Input
            id="sim-start-time"
            type="time"
            className={cn(fieldClass, "h-8 px-2 tabular-nums")}
            value={time}
            onChange={(e) => {
              if (!e.target.value) return
              const [h, m] = e.target.value.split(":").map(Number)
              const next = valid ? new Date(at) : new Date()
              next.setHours(h, m, 0, 0)
              onChange(format(next, LOCAL_MINUTE))
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** What the canvas highlights for a simulation: the visited steps and the one in focus. */
export type SimulationView = { visited: string[]; focus: string | null; taken: string[] }
