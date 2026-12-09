import * as React from "react"
import { BugPlayIcon, CheckIcon, ChevronRightIcon, Loader2Icon, SaveIcon, SparklesIcon, Trash2Icon, XIcon } from "lucide-react"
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
import { quietButtonClass, textButtonClass } from "./styles"
import { useSavedSimulations, useSimulationAction } from "./hooks"
import { useMcpServerName } from "./option-hooks"
import { WorkflowApiError, workflowsApi, type SavedSimulation, type ValidationIssue, type WorkflowDefinition } from "./workflows-api"
import { cn } from "@/lib/utils"

/*
 * Simulate runs the draft once on a fake clock. Every outside effect (tool,
 * HTTP, AI, classification, agent reply) answers with dummy data
 * unless a step override says otherwise, so a run needs nothing but an input.
 * The steps are then confirmed one by one on the canvas (StepReviewCard).
 */

const DEFAULT_INPUT = '{\n  "id": 1\n}'
const OVERRIDES_HINT = '{\n  "<nodeId>": { "results": [{ "ok": true }] }\n}'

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
 * Saved scenarios: pick one to fill the input and step overrides, save the
 * editors as a new one or back into the picked one, or have the helper model
 * draft one from the draft on screen (and an optional brief).
 */
function ScenarioPicker({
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
  /** The editors as a scenario's input and overrides; throws on bad JSON. */
  read: () => { input: unknown; overrides: Record<string, unknown> }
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
    <PanelSection title="Scenarios" hint="Saved inputs and step overrides for this signal. Pick one to load it, then Run.">
      {isLoading ? <Loader2Icon className="size-3.5 animate-spin text-[var(--wf-ink-3)]" /> : null}
      {!isLoading && scenarios.length === 0 ? <p className="text-xs text-[var(--wf-ink-3)]">No scenarios yet. Save the editors as one, or draft one with AI.</p> : null}
      {scenarios.length > 0 ? (
        <ul className="grid max-h-56 gap-0.5 overflow-y-auto">
          {scenarios.map((s) => (
            <li key={s.id} className="group flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onPick(s.id === selected ? null : s)}
                className={cn(
                  "h-auto min-w-0 flex-1 justify-start rounded px-1.5 py-1 text-left font-normal",
                  s.id === selected ? "bg-[var(--wf-accent-soft)] font-medium hover:bg-[var(--wf-accent-soft)]" : quietButtonClass.replace("text-[var(--wf-ink-3)] ", ""),
                )}
              >
                <span className="grid min-w-0">
                  <span className="truncate">{s.name}</span>
                  {s.description ? <span className="truncate text-[11px] text-[var(--wf-ink-3)]">{s.description}</span> : null}
                </span>
              </Button>
              <Button type="button" variant="ghost" size="xs" aria-label={`Delete ${s.name}`} disabled={busy} onClick={() => remove(s)} className={cn(quietButtonClass, "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")}>
                <Trash2Icon className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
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

export function SimulatePanel({
  workflowId,
  definition,
  settings,
  review,
  onSelectNode,
}: {
  workflowId: string
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  review: SimulationReview
  /** Selects a step on the canvas, for an issue that names one. */
  onSelectNode: (id: string) => void
}) {
  const [refusal, setRefusal] = React.useState<Refusal | null>(null)
  const [input, setInput] = React.useState(DEFAULT_INPUT)
  const [overrides, setOverrides] = React.useState("")
  const [overridesOpen, setOverridesOpen] = React.useState(false)
  const [scenario, setScenario] = React.useState<string | null>(null)
  const [running, setRunning] = React.useState(false)
  const scenarios = useFeature("signalSimulations")
  const serverName = useMcpServerName()
  const { result, steps, cursor, verdicts, reviewing, stepwise } = review

  const pick = (s: SavedSimulation | null) => {
    setScenario(s?.id ?? null)
    if (!s) return
    setInput(toField(s.input))
    setOverrides(toField(s.overrides))
    if (toField(s.overrides)) setOverridesOpen(true)
  }

  const readEditors = () => {
    const nodes = parseField("Step overrides", overrides, {})
    if (!nodes || typeof nodes !== "object" || Array.isArray(nodes)) throw new Error("Step overrides must be a JSON object")
    return { input: parseField("Input", input, {}), overrides: nodes as Record<string, unknown> }
  }

  const run = async () => {
    setRunning(true)
    setRefusal(null)
    try {
      const nodes = parseField("Step overrides", overrides, {})
      review.load(
        await workflowsApi.simulate(workflowId, {
          definition,
          settings,
          input: parseField("Input", input, {}),
          script: { nodes },
          subject: { type: "test", id: "1" },
        }),
      )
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
      {scenarios ? <ScenarioPicker workflowId={workflowId} definition={definition} settings={settings} selected={scenario} onPick={pick} read={readEditors} /> : null}
      <PanelSection title="Simulate" hint="Runs the current draft on a fake clock with dummy data for every tool, HTTP, AI and agent step. Nothing real is called.">
        <span className="text-xs text-[var(--wf-ink-3)]">Input (becomes input.*)</span>
        <CodeEditor value={input} onChange={setInput} minLines={3} maxHeight={220} />
        <Collapsible className="group/overrides" open={overridesOpen} onOpenChange={setOverridesOpen}>
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className={cn(textButtonClass, "gap-1")}>
              <ChevronRightIcon className="size-3 transition-transform group-data-[open]/overrides:rotate-90 group-data-[state=open]/overrides:rotate-90" /> Step overrides (optional)
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 grid gap-1.5">
            <span className="text-xs text-[var(--wf-ink-3)]">By node id: {"{ results: [...] }"} returns those in order (the last repeats); {'{ error: "..." }'} fails the step.</span>
            <CodeEditor value={overrides} onChange={setOverrides} placeholder={OVERRIDES_HINT} minLines={4} maxHeight={260} />
          </CollapsibleContent>
        </Collapsible>
        <Label className="items-start gap-2 text-xs leading-normal font-normal text-[var(--wf-ink-2)]">
          <Switch checked={stepwise} onCheckedChange={review.setStepwise} className="mt-0.5" />
          <span>
            <span className="font-medium text-[var(--wf-ink)]">Confirm every step</span>
            <span className="block text-[var(--wf-ink-3)]">A card opens next to each step on the canvas. Press Enter if it looks right, N if not, S to skip to the next decision.</span>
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
          title={reviewing ? `Reviewing step ${cursor + 1} of ${steps.length}` : `Reviewed ${steps.length} steps`}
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
                    <span className="wf-mono w-6 text-right text-[var(--wf-ink-3)] tabular-nums">{s.index + 1}</span>
                    {v?.verdict === "ok" ? <CheckIcon className="size-3.5 text-[var(--wf-ok)]" /> : v?.verdict === "wrong" ? <XIcon className="size-3.5 text-[var(--wf-bad)]" /> : <span className="size-3.5" />}
                    <span className="min-w-0 flex-1 truncate">
                      {s.nodeName ?? s.nodeId}
                      {s.workflow !== "simulated" ? <span className="text-[var(--wf-ink-3)]"> · {s.workflow}</span> : null}
                    </span>
                    <span className="shrink-0 text-[var(--wf-ink-3)]">{stepOutcome(s)}</span>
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
