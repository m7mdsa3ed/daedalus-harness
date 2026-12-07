import * as React from "react"
import { BugPlayIcon, CheckIcon, ChevronRightIcon, Loader2Icon, XIcon } from "lucide-react"
import { toast } from "@/lib/toast"
import { Badge } from "@/components/ui/badge"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { CodeBlock, CodeEditor } from "./CodeEditor"
import { PanelSection } from "./panels"
import { fmtStepTime, stepOutcome, type SimulationReview } from "./simulation"
import { quietButtonClass, textButtonClass } from "./styles"
import { workflowsApi, type WorkflowDefinition } from "./workflows-api"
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

export function SimulatePanel({ workflowId, definition, settings, review }: { workflowId: string; definition: WorkflowDefinition; settings: Record<string, unknown>; review: SimulationReview }) {
  const [input, setInput] = React.useState(DEFAULT_INPUT)
  const [overrides, setOverrides] = React.useState("")
  const [running, setRunning] = React.useState(false)
  const { result, steps, cursor, verdicts, reviewing, stepwise } = review

  const run = async () => {
    setRunning(true)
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
      toast.error(err instanceof Error ? err.message : String(err))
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
      <PanelSection title="Simulate" hint="Runs the current draft on a fake clock with dummy data for every tool, HTTP, AI and agent step. Nothing real is called.">
        <span className="text-xs text-[var(--wf-ink-3)]">Input (becomes input.*)</span>
        <CodeEditor value={input} onChange={setInput} minLines={3} maxHeight={220} />
        <Collapsible className="group/overrides">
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
                      <span className="text-[var(--wf-ink-3)]">{fmtStepTime(t.at)}</span> <span className="wf-mono">{t.server}.{t.tool}</span>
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
