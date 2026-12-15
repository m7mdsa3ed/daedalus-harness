import * as React from "react"
import { NodeToolbar, Position } from "@xyflow/react"
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronsRightIcon,
  ClockIcon,
  CircleDotIcon,
  FastForwardIcon,
  GitBranchIcon,
  PhoneIcon,
  PlugIcon,
  SendIcon,
  XIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "./ui-compat"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui-compat"
import { Input } from "@/components/ui/input"
import { Kbd } from "@/components/ui/kbd"
import { Progress } from "@/components/ui/progress"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { CodeBlock, CodeEditor } from "./CodeEditor"
import { fieldClass, quietButtonClass } from "./styles"
import { branchReason, fmtStepTime, stateChanges, stepOutcome, timeJump, waitLine, type SimulationReview } from "./simulation"
import type { SimulationStep, WorkflowDefinition } from "./workflows-api"
import { cn } from "@/lib/utils"

/*
 * The review card for the step being confirmed, pinned beside that step on the
 * canvas. It says what happened in plain words first (outcome, why, what
 * changed, where it goes next), keeps raw data folded, and offers one-key
 * verdicts. Steps from a subflow have no node here; they show as a banner.
 */

function short(v: unknown): string {
  if (v === undefined) return "—"
  const s = typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v)
  return s.length > 48 ? `${s.slice(0, 45)}…` : s
}

/** Inline shortcut hint inside the card's small text buttons. */
const hintKbd = "wf-mono h-4 min-w-4 bg-[var(--wf-panel-2)] px-1 text-[10px] text-[var(--wf-ink-3)]"
/** The card's small footer actions. */
const footButton = cn(quietButtonClass, "h-auto gap-0.5 rounded px-1 py-0.5 text-[11px] disabled:opacity-40")

function StepBody({ review, step, definition, nameOf }: { review: SimulationReview; step: SimulationStep; definition: WorkflowDefinition; nameOf: (id: string) => string }) {
  const changes = React.useMemo(() => stateChanges(review.steps, step.index), [review.steps, step.index])
  const why = branchReason(step, definition)
  const jump = timeJump(review.steps, step.index)
  const tone = step.kind === "error" ? "bad" : step.kind === "wait" ? "warn" : step.kind === "end" ? "ok" : "flow"

  return (
    <div className="grid gap-2.5">
      {jump ? (
        <p className="-mb-1 flex items-center gap-1.5 text-[11px] text-[var(--wf-ink-3)]">
          <ClockIcon className="size-3" /> {jump}
        </p>
      ) : null}

      {/* What happened, in one line */}
      <div className="flex items-center gap-2">
        <span className="wf-step-outcome" data-tone={tone}>
          {step.kind === "done" ? <ArrowRightIcon className="size-3" /> : <CircleDotIcon className="size-3" />}
          {stepOutcome(step)}
        </span>
        {step.next ? (
          <span className="min-w-0 truncate text-xs text-[var(--wf-ink-2)]">
            then <b className="font-medium text-[var(--wf-ink)]">{nameOf(step.next)}</b>
          </span>
        ) : null}
      </div>

      {why ? (
        <p className="flex items-start gap-1.5 text-xs text-[var(--wf-ink-2)]">
          <GitBranchIcon className="mt-0.5 size-3.5 shrink-0 text-[var(--wf-ink-3)]" />
          <span className="wf-mono min-w-0 break-words text-[11px]">{why}</span>
        </p>
      ) : null}
      {step.kind === "wait" && waitLine(step.wait) ? (
        <p className="flex items-center gap-1.5 text-xs text-[var(--wf-ink-2)]">
          <ClockIcon className="size-3.5 text-[var(--wf-ink-3)]" /> Waits {waitLine(step.wait)}
        </p>
      ) : null}
      {step.error ? <p className="rounded-md bg-[color-mix(in_oklch,var(--wf-bad)_10%,transparent)] px-2 py-1.5 text-xs text-[var(--wf-bad)]">{step.error}</p> : null}

      {step.calls.map((c, i) => (
        <p key={i} className="flex items-center gap-1.5 text-xs">
          <PhoneIcon className="size-3.5 text-[var(--wf-ink-3)]" /> Called <span className="wf-mono text-[11px]">{c.number}</span>:
          <b className="font-medium">{String(c.result.bucket ?? "").replace(/_/g, " ")}</b>
        </p>
      ))}
      {(step.messages ?? []).map((m, i) => (
        <p key={`m${i}`} className="flex items-start gap-1.5 text-xs">
          <SendIcon className="mt-0.5 size-3.5 shrink-0 text-[var(--wf-ink-3)]" /> Sent: <span className="min-w-0 whitespace-pre-wrap">{m.text}</span>
        </p>
      ))}
      {step.toolCalls.map((t, i) => (
        <Collapsible key={i} className="rounded-md border border-[var(--wf-line)] px-2 py-1">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className="h-auto w-full justify-start gap-1.5 px-0 font-normal hover:bg-transparent dark:hover:bg-transparent">
              <PlugIcon className="size-3.5 text-[var(--wf-ink-3)]" />
              <span className="wf-mono truncate text-[11px]">{String(t.args.mutation ?? t.args.query ?? t.tool)}</span>
              <span className="ml-auto text-[10px] text-[var(--wf-ink-3)]">{t.tool}</span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CodeEditor value={JSON.stringify(t.args, null, 2)} readOnly minLines={1} maxHeight={180} className="mt-1" />
          </CollapsibleContent>
        </Collapsible>
      ))}

      {changes.length > 0 ? (
        <div className="grid gap-1">
          <p className="text-[11px] font-medium text-[var(--wf-ink-3)]">State changed</p>
          <ul className="grid gap-0.5 rounded-md bg-[var(--wf-panel-2)] p-1.5">
            {changes.slice(0, 8).map((c) => (
              <li key={c.key} className="wf-mono grid grid-cols-[auto_1fr] items-baseline gap-x-2 text-[11px]">
                <span className="text-[var(--wf-code-key)]">{c.key}</span>
                <span className="min-w-0 truncate">
                  {c.kind === "added" ? null : <span className="text-[var(--wf-ink-3)] line-through">{short(c.before)}</span>}
                  {c.kind === "changed" ? <span className="text-[var(--wf-ink-3)]"> → </span> : null}
                  {c.kind === "removed" ? null : <span>{short(c.after)}</span>}
                </span>
              </li>
            ))}
            {changes.length > 8 ? <li className="text-[11px] text-[var(--wf-ink-3)]">and {changes.length - 8} more</li> : null}
          </ul>
        </div>
      ) : null}

      {step.scripted ? <p className="text-[11px] text-[var(--wf-accent)]">Answered or set by the scenario, not dummy data.</p> : null}

      {/* What the step was handed and what it gave back, side by side under two folds. */}
      {step.input !== undefined && step.input !== null ? (
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className="h-auto p-0 text-[11px] font-normal text-[var(--wf-ink-3)] hover:bg-transparent hover:text-[var(--wf-ink)] dark:hover:bg-transparent">
              Input
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CodeBlock value={step.input} className="mt-1 max-h-48" />
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      {step.output !== undefined && step.output !== null ? (
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className="h-auto p-0 text-[11px] font-normal text-[var(--wf-ink-3)] hover:bg-transparent hover:text-[var(--wf-ink)] dark:hover:bg-transparent">
              Output
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CodeBlock value={step.output} className="mt-1 max-h-48" />
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  )
}

function Verdicts({ review }: { review: SimulationReview }) {
  const [noting, setNoting] = React.useState(false)
  const [note, setNote] = React.useState("")
  const inputRef = React.useRef<HTMLInputElement>(null)
  const { cursor, steps } = review

  const wrong = React.useCallback(() => {
    if (!noting) {
      setNoting(true)
      requestAnimationFrame(() => inputRef.current?.focus())
      return
    }
    review.decide("wrong", note.trim() || undefined)
    setNote("")
    setNoting(false)
  }, [noting, note, review])

  // Keys: Enter/Y confirm, N/X wrong (asks for a note), S skip to the next step that matters, ← back.
  // Not Backspace: on the canvas it deletes the selected step.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const k = e.key.toLowerCase()
      if (k === "enter" || k === "y") {
        e.preventDefault()
        review.decide("ok")
      } else if (k === "n" || k === "x") {
        e.preventDefault()
        wrong()
      } else if (k === "s") {
        e.preventDefault()
        review.skipToInteresting()
      } else if (k === "arrowleft" && cursor > 0) {
        e.preventDefault()
        review.back()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [cursor, review, wrong])

  return (
    <div className="grid gap-2">
      {noting ? (
        <Input
          ref={inputRef}
          className={cn(fieldClass, "h-8 border-[color-mix(in_oklch,var(--wf-bad)_45%,var(--wf-line))] px-2 text-xs md:text-xs")}
          placeholder="What should have happened? Enter to save"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              wrong()
            } else if (e.key === "Escape") {
              e.stopPropagation()
              setNoting(false)
            }
          }}
        />
      ) : null}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-1.5">
        <Button type="button" size="sm" className="justify-between" onClick={() => review.decide("ok")}>
          <span className="inline-flex items-center gap-1.5">
            <CheckIcon className="size-3.5" /> Looks right
          </span>
          <Kbd className="h-4 bg-transparent text-[10px] text-current opacity-60">↵</Kbd>
        </Button>
        <Button type="button" variant="outline" size="sm" className={cn("justify-between", noting && "border-[var(--wf-bad)] text-[var(--wf-bad)] dark:border-[var(--wf-bad)]")} onClick={wrong}>
          <span className="inline-flex items-center gap-1.5">
            <XIcon className="size-3.5" /> {noting ? "Save" : "Wrong"}
          </span>
          <Kbd className="h-4 bg-transparent text-[10px] text-current opacity-60">N</Kbd>
        </Button>
      </div>
      <div className="flex items-center gap-1 text-[11px] text-[var(--wf-ink-3)]">
        <Button type="button" variant="ghost" size="xs" className={footButton} onClick={review.back} disabled={cursor === 0}>
          <ChevronLeftIcon className="size-3" /> Back <Kbd className={hintKbd}>←</Kbd>
        </Button>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className={footButton} onClick={review.skipToInteresting}>
              <FastForwardIcon className="size-3" /> Skip to next decision <Kbd className={hintKbd}>S</Kbd>
            </Button>
          </TooltipTrigger>
          <TooltipContent className="max-w-64">Confirm plain steps and stop at the next call, write, branch, wait, error or breakpoint</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className={cn(footButton, "ml-auto")} onClick={review.confirmRest}>
              <ChevronsRightIcon className="size-3" /> All right
            </Button>
          </TooltipTrigger>
          <TooltipContent>{`Confirm all ${steps.length - cursor} remaining steps`}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  )
}

function Header({ review, step, onClose }: { review: SimulationReview; step: SimulationStep; onClose: () => void }) {
  const pct = (review.cursor / Math.max(1, review.steps.length)) * 100
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center gap-2">
        <Badge variant="secondary" className="wf-mono rounded bg-[var(--wf-panel-2)] px-1.5 py-0 text-[10.5px] font-normal text-[var(--wf-ink-2)] tabular-nums">
          {review.cursor + 1}/{review.steps.length}
        </Badge>
        <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--wf-ink-3)]">{fmtStepTime(step.at)}</span>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Stop reviewing" onClick={onClose} className={cn(quietButtonClass, "size-5 rounded")}>
          <XIcon className="size-3.5" />
        </Button>
      </div>
      <Progress value={pct} aria-label="Review progress" className="h-0.5 bg-[var(--wf-panel-2)] [&>[data-slot=progress-indicator]]:bg-[var(--wf-accent)] [&>[data-slot=progress-indicator]]:duration-200" />
    </div>
  )
}

/** The floating card next to the step under review. */
export function StepReviewCard({
  review,
  definition,
  vertical,
  onClose,
}: {
  review: SimulationReview
  definition: WorkflowDefinition
  vertical: boolean
  onClose: () => void
}) {
  const step = review.current
  const nameOf = React.useCallback((id: string) => definition.nodes.find((n) => n.id === id)?.name ?? id, [definition.nodes])
  if (!step) return null
  const inThisFlow = step.workflow === "simulated" && definition.nodes.some((n) => n.id === step.nodeId)

  const card = (
    <div className="wf-scope wf-step-card nodrag nopan nowheel w-[300px]" onPointerDown={(e) => e.stopPropagation()}>
      <Header review={review} step={step} onClose={onClose} />
      {/* Only the details scroll; the verdict buttons stay in reach. */}
      <div className="wf-step-card-body">
        {!inThisFlow ? (
          <p className="mb-2 text-xs text-[var(--wf-ink-2)]">
            In <b className="font-medium">{step.workflow}</b>: <b className="font-medium">{step.nodeName ?? step.nodeId}</b>
          </p>
        ) : null}
        <StepBody review={review} step={step} definition={definition} nameOf={nameOf} />
      </div>
      <Verdicts review={review} />
    </div>
  )

  // A subflow's step has no node on this canvas: float the card over the canvas instead.
  if (!inThisFlow) return <div className="pointer-events-auto absolute top-16 left-1/2 z-10 -translate-x-1/2">{card}</div>
  return (
    <NodeToolbar nodeId={step.nodeId} isVisible position={vertical ? Position.Right : Position.Bottom} offset={14} align={vertical ? "start" : "start"}>
      {card}
    </NodeToolbar>
  )
}
