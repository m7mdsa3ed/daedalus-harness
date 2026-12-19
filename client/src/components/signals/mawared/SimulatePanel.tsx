import * as React from "react"
import { BugPlayIcon, CheckIcon, Loader2Icon, SaveIcon, SparklesIcon, Trash2Icon, XIcon } from "lucide-react"
import { toast } from "@/lib/toast"
import { useFeature } from "@/lib/queries/surfaces"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { CodeBlock, CodeEditor } from "./CodeEditor"
import { IssueList, PanelSection } from "./panels"
import { fmtStepTime, stepOutcome, type SimulationReview } from "./simulation"
import { quietButtonClass } from "./styles"
import { useRefreshSimulationRuns, useSavedSimulations, useSimulationAction } from "./hooks"
import { ScenarioPicker } from "./ScenarioPicker"
import { SimulationWalk } from "./SimulationWalk"
import { StepReview } from "./StepCard"
import { PathRow } from "./SimulationPath"
import { ToggleGroup, ToggleGroupItem } from "./ui-compat"
import { useMcpServerName } from "./option-hooks"
import { RunSetup, StepScriptsEditor } from "./ScenarioEditor"
import { readScripts, readSetup, simulateBody, tidyScripts, tidySetup, type ScenarioSetup, type StepScripts } from "./scenario"
import { WorkflowApiError, workflowsApi, type NodeTypeInfo, type SavedSimulation, type SimulationStep, type ValidationIssue, type WorkflowDefinition } from "./workflows-api"
import { cn } from "@/lib/utils"

/*
 * Simulate runs the draft once on a fake clock. Every outside effect (tool,
 * HTTP, AI, classification, agent reply) answers with dummy data unless the
 * scenario says otherwise, so a run needs nothing but an input. A scenario is
 * three things, each with its own section: how the run starts (Start), what
 * each step is handed and gives back (Steps), and a name to save them under
 * (Scenarios). The steps are then confirmed one by one at the top of this panel
 * (StepReview, with the canvas zoomed to the step), or read as a path here.
 *
 * Where the server can drive a run (feature signalSimulationWalk), the panel
 * has a second mode, Walk (SimulationWalk.tsx): the same draft run one
 * question at a time. Which mode shows is the builder's, so a run's "Open in
 * Scenarios" can switch to this mode and open a scenario in it.
 */

const DEFAULT_INPUT = '{\n  "id": 1\n}'

/** Parse a JSON field, naming it in the error. Empty means `fallback`. */
function parseField(label: string, text: string, fallback: unknown): unknown {
  if (!text.trim()) return fallback
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} is not valid JSON`)
  }
}

/** Why a run did not start: the server's message and, for a draft that fails validation, its issues. */
type Refusal = { message: string; issues: ValidationIssue[] }

function isIssueList(v: unknown): v is ValidationIssue[] {
  return Array.isArray(v) && v.every((i) => i && typeof i === "object" && typeof (i as ValidationIssue).message === "string" && ((i as ValidationIssue).level === "error" || (i as ValidationIssue).level === "warning"))
}

/** A stored JSON value as the editor shows it: nothing for null or an empty object. */
function toField(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) return ""
  return JSON.stringify(value, null, 2)
}

/**
 * Saved scenarios: pick one (in a dialog, ScenarioPicker.tsx) to fill the input
 * and step overrides, save the editors as a new one or back into the picked one,
 * delete the picked one, or have the helper model draft one from the draft on
 * screen (and an optional brief).
 */
function ScenarioLibrary({
  workflowId,
  definition,
  settings,
  selected,
  onPick,
  read,
}: {
  workflowId: string
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  selected: string | null
  onPick: (s: SavedSimulation | null) => void
  /** The editors as a scenario's input, run setup and step scripts; throws on bad JSON. */
  read: () => { input: unknown; overrides: Record<string, unknown>; setup?: Record<string, unknown> | null }
}) {
  const { data: scenarios = [], isLoading } = useSavedSimulations(workflowId)
  const action = useSimulationAction(workflowId)
  const [mode, setMode] = React.useState<"save" | "ai" | null>(null)
  const [text, setText] = React.useState("")
  const current = scenarios.find((s) => s.id === selected) ?? null

  /** The editors, or null with the JSON error toasted (a failed request is toasted by the mutation instead). */
  const readOrToast = () => {
    try {
      return read()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      return null
    }
  }

  const submit = () => {
    const ai = mode === "ai"
    const editors = ai ? null : readOrToast()
    if (!ai && !editors) return
    action.mutate(ai ? { kind: "generate", definition, settings, brief: text.trim() || undefined } : { kind: "create", data: { name: text.trim(), ...editors! } }, {
      onSuccess: (saved) => {
        if (saved) onPick(saved)
        if (saved && ai) toast.success(`Drafted "${saved.name}"`)
        setMode(null)
        setText("")
      },
    })
  }

  const update = () => {
    if (!current) return
    const editors = readOrToast()
    if (!editors) return
    action.mutate({ kind: "update", simId: current.id, data: editors }, { onSuccess: () => toast.success(`Saved "${current.name}"`) })
  }

  const remove = (s: SavedSimulation) => {
    action.mutate({ kind: "delete", simId: s.id })
    if (s.id === selected) onPick(null)
  }

  const busy = action.isPending
  return (
    <PanelSection title="Scenarios" hint="Saved ways to run this signal: a start, an input and each step's input and output. Pick one to load it, then Run.">
      {isLoading ? <Loader2Icon className="size-3.5 animate-spin text-[var(--wf-ink-3)]" /> : null}
      {!isLoading && scenarios.length === 0 ? <p className="text-xs text-[var(--wf-ink-3)]">No scenarios yet. Save the editors as one, or draft one with AI.</p> : null}
      {scenarios.length > 0 ? (
        <div className="flex min-w-0 items-center gap-1">
          <div className="min-w-0 flex-1">
            <ScenarioPicker scenarios={scenarios} value={selected} onChange={onPick} none="None: set the run up below" title="Open a scenario" aria-label="Open a scenario" />
          </div>
          {current ? (
            <Button type="button" variant="ghost" size="xs" aria-label={`Delete ${current.name}`} title={`Delete "${current.name}"`} disabled={busy} onClick={() => remove(current)} className={quietButtonClass}>
              <Trash2Icon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ) : null}
      {current?.description ? <p className="text-[11px] leading-[1.45] text-[var(--wf-ink-2)] [overflow-wrap:anywhere]">{current.description}</p> : null}
      {mode ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <Input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={mode === "ai" ? "What should it test? (optional)" : "Scenario name"} className="h-8 text-xs" />
          <Button type="submit" size="sm" disabled={busy || (mode === "save" && !text.trim())}>
            {busy ? <Loader2Icon className="size-3.5 animate-spin" /> : mode === "ai" ? <SparklesIcon className="size-3.5" /> : <SaveIcon className="size-3.5" />} {mode === "ai" ? "Draft" : "Save"}
          </Button>
          <Button type="button" variant="ghost" size="sm" aria-label="Cancel" disabled={busy} onClick={() => setMode(null)}>
            <XIcon className="size-3.5" />
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {current ? (
            <Button type="button" variant="outline" size="xs" disabled={busy} onClick={update}>
              <SaveIcon className="size-3" /> Save to "{current.name}"
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => setMode("save")}>
            <SaveIcon className="size-3" /> Save as new
          </Button>
          <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => setMode("ai")}>
            <SparklesIcon className="size-3" /> Draft with AI
          </Button>
        </div>
      )}
    </PanelSection>
  )
}

export type SimulateMode = "walk" | "scenarios"

type PanelProps = {
  workflowId: string
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  /** Step types by name: which steps have an outside answer, and their ports. */
  nodeInfo: Map<string, NodeTypeInfo>
  review: SimulationReview
  /** Selects a step on the canvas, for an issue that names one. */
  onSelectNode: (id: string) => void
  /** A scenario to open in the Scenarios mode once the saved list has it (a run or a walk just saved it); null when none is asked for. */
  openScenario: string | null
  /** Asks for a scenario to be opened in the Scenarios mode, or (null) says the ask was met. */
  onOpenScenario: (id: string | null) => void
}

const MODES: Array<{ value: SimulateMode; label: string }> = [
  { value: "walk", label: "Walk step by step" },
  { value: "scenarios", label: "Scenarios" },
]

export function SimulatePanel({ mode, onModeChange, ...props }: PanelProps & { mode: SimulateMode; onModeChange: (mode: SimulateMode) => void }) {
  const walk = useFeature("signalSimulationWalk")
  // An older server has no drive mode: the panel is the Scenarios mode alone, as it was.
  const shown: SimulateMode = walk ? mode : "scenarios"
  return (
    <div>
      {walk ? (
        <div className="px-4 pt-4">
          <ToggleGroup type="single" aria-label="Simulation mode" value={shown} onValueChange={(v) => v && v !== shown && onModeChange(v as SimulateMode)} spacing={1} className="w-full rounded-lg bg-[var(--wf-panel-2)] p-1">
            {MODES.map((m) => (
              <ToggleGroupItem
                key={m.value}
                value={m.value}
                className="h-auto flex-1 px-2 py-1 text-xs text-[var(--wf-ink-3)] hover:bg-transparent hover:text-[var(--wf-ink)] data-[pressed]:bg-[var(--wf-panel)] data-[pressed]:text-[var(--wf-ink)] data-[pressed]:shadow-sm"
              >
                {m.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      ) : null}
      {shown === "walk" ? (
        <SimulationWalk
          workflowId={props.workflowId}
          definition={props.definition}
          settings={props.settings}
          nodeInfo={props.nodeInfo}
          review={props.review}
          onSelectNode={props.onSelectNode}
          onOpenScenario={(id) => {
            props.onOpenScenario(id)
            onModeChange("scenarios")
          }}
        />
      ) : (
        <ScenariosView {...props} />
      )}
    </div>
  )
}

/** The Scenarios mode: a scenario's start, its step scripts, Run and the review of what came out. */
function ScenariosView({ workflowId, definition, settings, nodeInfo, review, onSelectNode, openScenario, onOpenScenario }: PanelProps) {
  const [refusal, setRefusal] = React.useState<Refusal | null>(null)
  const [input, setInput] = React.useState(DEFAULT_INPUT)
  const [setup, setSetup] = React.useState<ScenarioSetup>({})
  const [scripts, setScripts] = React.useState<StepScripts>({})
  // Bumped when a scenario is loaded: the JSON boxes below hold their own text and take the new values on remount.
  const [loaded, setLoaded] = React.useState(0)
  const [scenario, setScenario] = React.useState<string | null>(null)
  const [running, setRunning] = React.useState(false)
  const scenarios = useFeature("signalSimulations")
  // An older server reads only results and errors, and a scenario there has no setup: the step map stays a JSON box.
  const stepScripts = useFeature("signalStepScripts")
  // Every run is kept and listed in Runs, flagged as a simulation, where the server can.
  const keepRuns = useFeature("signalSimulationRuns")
  const refreshRuns = useRefreshSimulationRuns(workflowId)
  const serverName = useMcpServerName()
  const { result, steps, cursor, verdicts, reviewing, stepwise } = review

  const pick = (s: SavedSimulation | null) => {
    setScenario(s?.id ?? null)
    if (!s) return
    setInput(toField(s.input))
    setSetup(readSetup(s.setup))
    setScripts(readScripts(s.overrides))
    setLoaded((n) => n + 1)
  }

  // A scenario asked for from elsewhere (a run's "Create a simulation", a saved walk) opens once the list has it.
  const { data: saved } = useSavedSimulations(workflowId)
  const asked = openScenario ? saved?.find((s) => s.id === openScenario) : undefined
  React.useEffect(() => {
    if (!asked) return
    setScenario(asked.id)
    setInput(toField(asked.input))
    setSetup(readSetup(asked.setup))
    setScripts(readScripts(asked.overrides))
    setLoaded((n) => n + 1)
    onOpenScenario(null)
  }, [asked, onOpenScenario])

  const readEditors = () => ({
    input: parseField("Input", input, {}),
    overrides: tidyScripts(scripts) as Record<string, unknown>,
    // null clears a saved setup; an older server is never sent one.
    ...(stepScripts ? { setup: tidySetup(setup) as Record<string, unknown> | null } : {}),
  })

  const run = async () => {
    setRunning(true)
    setRefusal(null)
    try {
      const body = simulateBody({ definition, settings, input: parseField("Input", input, {}), setup: stepScripts ? setup : {}, scripts })
      const from = saved?.find((s) => s.id === scenario)
      review.load(await workflowsApi.simulate(workflowId, keepRuns ? { ...body, save: { ...(from ? { scenarioId: from.id, scenarioName: from.name } : {}) } } : body))
      if (keepRuns) void refreshRuns()
    } catch (err) {
      // A refusal from the server is drawn in the panel, where its issues can be clicked; only a local fault (bad JSON) is a toast.
      if (err instanceof WorkflowApiError) setRefusal({ message: err.message, issues: isIssueList(err.details) ? err.details : [] })
      else toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRunning(false)
    }
  }

  const counts = { ok: 0, wrong: 0 }
  for (const v of Object.values(verdicts)) counts[v.verdict]++
  const wrong = Object.entries(verdicts)
    .filter(([, v]) => v.verdict === "wrong")
    .map(([i, v]) => ({ step: steps[Number(i)], note: v.note }))
  const done = result !== null && (!stepwise || !reviewing)

  return (
    <div>
      {reviewing ? <StepReview review={review} definition={definition} onClose={() => review.setStepwise(false)} /> : null}
      {scenarios ? <ScenarioLibrary workflowId={workflowId} definition={definition} settings={settings} selected={scenario} onPick={pick} read={readEditors} /> : null}
      {stepScripts ? (
        <RunSetup setup={setup} onChange={setSetup} definition={definition} resetKey={loaded}>
          <CodeEditor value={input} onChange={setInput} minLines={3} maxHeight={220} aria-label="Input" />
        </RunSetup>
      ) : (
        <PanelSection title="Input" hint="What the run starts with (input.*).">
          <CodeEditor value={input} onChange={setInput} minLines={3} maxHeight={220} aria-label="Input" />
        </PanelSection>
      )}
      <StepScriptsEditor definition={definition} nodeInfo={nodeInfo} scripts={scripts} onChange={setScripts} resetKey={loaded} onSelectNode={onSelectNode} formless={!stepScripts} />
      <PanelSection title="Simulate" hint={`Runs the current draft on a fake clock. Nothing real is called: every tool, HTTP, AI and agent step answers what the steps above say, or dummy data.${keepRuns ? " Each run is kept under Runs, flagged as a simulation." : ""}`}>
        <Label className="items-start gap-2 text-xs leading-normal font-normal text-[var(--wf-ink-2)]">
          <Switch checked={stepwise} onCheckedChange={review.setStepwise} className="mt-0.5" />
          <span>
            <span className="font-medium text-[var(--wf-ink)]">Confirm every step</span>
            <span className="block text-[var(--wf-ink-3)]">The panel shows each step and the canvas zooms to it. Press Enter if it looks right, N if not, S to skip to the next decision.</span>
          </span>
        </Label>
        <Button type="button" size="sm" onClick={() => void run()} disabled={running}>
          {running ? <Loader2Icon className="size-3.5 animate-spin" /> : <BugPlayIcon className="size-3.5" />} {result ? "Run again" : "Run"}
        </Button>
      </PanelSection>

      {refusal ? (
        <PanelSection
          title="Could not run"
          hint={refusal.issues.length ? "The draft has problems the simulator refuses. Click one to open its step." : undefined}
          action={
            <Button type="button" variant="ghost" size="xs" aria-label="Dismiss" className={quietButtonClass} onClick={() => setRefusal(null)}>
              <XIcon className="size-3.5" />
            </Button>
          }
        >
          <p className="text-xs text-[var(--wf-bad)]">{refusal.message}</p>
          {refusal.issues.length ? <IssueList issues={refusal.issues} onSelectNode={onSelectNode} /> : null}
        </PanelSection>
      ) : null}

      {result?.notStarted ? (
        <PanelSection title="Not started">
          <p className="text-xs text-[var(--wf-bad)]">{result.notStarted}</p>
        </PanelSection>
      ) : null}

      {result && stepwise ? (
        <PanelSection
          title={reviewing ? `All ${steps.length} steps` : `Reviewed ${steps.length} steps`}
          action={
            <span className="flex items-center gap-2 text-[11px] tabular-nums">
              <span className="text-[var(--wf-ok)]">{counts.ok} right</span>
              <span className={counts.wrong ? "text-[var(--wf-bad)]" : "text-[var(--wf-ink-3)]"}>{counts.wrong} wrong</span>
            </span>
          }
          hint="Click a step to go back to it. The dot sets a breakpoint: skipping always stops there."
        >
          <ol className="grid max-h-72 gap-0.5 overflow-y-auto">
            {steps.map((s) => {
              const v = verdicts[s.index]
              const bp = review.breakpoints.has(s.nodeId)
              return (
                <li key={s.index} className="group flex items-center gap-1">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        aria-label={bp ? "Remove breakpoint" : "Stop here when skipping"}
                        onClick={() => review.toggleBreakpoint(s.nodeId)}
                        className={cn("size-3 min-w-0 rounded-full border p-0", bp ? "border-[var(--wf-bad)] bg-[var(--wf-bad)] hover:bg-[var(--wf-bad)]" : "border-transparent hover:bg-transparent group-hover:border-[var(--wf-line-strong)] dark:hover:bg-transparent")}
                      />
                    </TooltipTrigger>
                    <TooltipContent side="left">{bp ? "Remove breakpoint" : "Stop here when skipping"}</TooltipContent>
                  </Tooltip>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={s.index > cursor}
                    onClick={() => review.jump(s.index)}
                    className={cn(
                      "h-auto min-w-0 flex-1 justify-start gap-2 rounded px-1.5 py-1 text-left font-normal disabled:opacity-40",
                      s.index === cursor && reviewing ? "bg-[var(--wf-accent-soft)] font-medium hover:bg-[var(--wf-accent-soft)]" : quietButtonClass.replace("text-[var(--wf-ink-3)] ", ""),
                    )}
                  >
                    <span className="wf-mono w-6 shrink-0 self-end text-right text-[var(--wf-ink-3)] tabular-nums">{s.index + 1}</span>
                    <PathRow step={s} steps={steps}>
                      {v?.verdict === "ok" ? <CheckIcon className="size-3.5 shrink-0 text-[var(--wf-ok)]" /> : v?.verdict === "wrong" ? <XIcon className="size-3.5 shrink-0 text-[var(--wf-bad)]" /> : <span className="size-3.5 shrink-0" />}
                    </PathRow>
                  </Button>
                </li>
              )
            })}
          </ol>
        </PanelSection>
      ) : null}

      {done ? (
        <>
          {stepwise && steps.length > 0 ? (
            <PanelSection title="Review">
              {wrong.length === 0 ? (
                <p className="flex items-center gap-1.5 text-xs text-[var(--wf-ok)]">
                  <CheckIcon className="size-3.5" /> All {steps.length} steps look right.
                </p>
              ) : (
                <ul className="grid gap-1.5">
                  {wrong.map(({ step, note }) => (
                    <li key={step.index} className="rounded-md border border-[color-mix(in_oklch,var(--wf-bad)_35%,transparent)] px-2 py-1.5 text-xs">
                      <Button type="button" variant="link" size="xs" className="h-auto p-0 text-xs text-[var(--wf-ink)]" onClick={() => review.jump(step.index)}>
                        {step.index + 1}. {step.nodeName ?? step.nodeId}
                      </Button>
                      <span className="ml-1 text-[var(--wf-ink-3)]">{stepOutcome(step)}</span>
                      {note ? <p className="mt-0.5 text-[var(--wf-ink-2)]">{note}</p> : null}
                    </li>
                  ))}
                </ul>
              )}
            </PanelSection>
          ) : null}
          <PanelSection title="Result">
            <div className="flex items-center gap-2">
              <Badge variant="outline" className="wf-pill" data-status={result.instance?.status}>
                {result.instance?.status ?? "-"}
              </Badge>
              <span className="text-xs text-[var(--wf-ink-3)]">ended {new Date(result.endedAt).toLocaleString()}</span>
            </div>
            {result.instance?.error ? <p className="text-xs text-[var(--wf-bad)]">{result.instance.error}</p> : null}
            <CodeBlock value={result.instance?.context.result ?? null} />
          </PanelSection>
          {!stepwise && steps.length > 0 ? (
            <PanelSection title={`Path · ${steps.length} steps`} hint="Every step the run took, in order, with the time whenever the clock moved. A dot marks a step the scenario answered. Click one to find it on the canvas.">
              <ol className="grid max-h-96 gap-0.5 overflow-y-auto">
                {steps.map((s) => (
                  <li key={s.index}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={s.workflow !== "simulated"}
                      onClick={() => onSelectNode(s.nodeId)}
                      className={cn("h-auto w-full min-w-0 justify-start gap-2 rounded px-1.5 py-1 text-left font-normal disabled:opacity-100", quietButtonClass.replace("text-[var(--wf-ink-3)] ", ""))}
                    >
                      <span className="wf-mono w-6 shrink-0 self-end text-right text-[var(--wf-ink-3)] tabular-nums">{s.index + 1}</span>
                      <PathRow step={s} steps={steps} />
                    </Button>
                  </li>
                ))}
              </ol>
            </PanelSection>
          ) : null}
          <PanelSection title={`Tool calls · ${result.toolCalls.length}`}>
            <div className="grid gap-1.5">
              {result.toolCalls.slice(0, 60).map((t, i) => (
                <Collapsible key={i} className="rounded-md border border-[var(--wf-line)] px-2 py-1">
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="ghost" size="xs" className="h-auto w-full justify-start px-0 font-normal hover:bg-transparent dark:hover:bg-transparent">
                      <span className="text-[var(--wf-ink-3)]">{fmtStepTime(t.at)}</span> <span className="wf-mono">{serverName(t.server)}.{t.tool}</span>
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <CodeEditor value={JSON.stringify(t.args, null, 2)} readOnly minLines={1} maxHeight={220} className="mt-1" />
                  </CollapsibleContent>
                </Collapsible>
              ))}
            </div>
          </PanelSection>
        </>
      ) : null}
    </div>
  )
}
