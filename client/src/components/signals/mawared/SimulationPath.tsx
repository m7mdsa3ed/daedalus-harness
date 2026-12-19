import * as React from "react"
import { CheckIcon, XIcon } from "lucide-react"
import { Button } from "./ui-compat"
import { fmtStepTime, stepOutcome, timeJump } from "./simulation"
import type { ScenarioCheck, ScenarioSaved, SimulationStep } from "./workflows-api"
import { cn } from "@/lib/utils"

/* What the Simulate panel and the run view both draw of a simulation: a step of
   its path, the checks a scenario's run passed or failed, and what saving a walk
   or a run as a scenario came to. */

const short = (v: unknown) => {
  const s = JSON.stringify(v ?? null)
  return s.length > 80 ? `${s.slice(0, 77)}...` : s
}

/** A scenario's checks, each with what it expected and what came out when it failed. */
export function CheckList({ checks }: { checks: ScenarioCheck[] }) {
  if (!checks.length) return null
  return (
    <ul className="grid gap-1">
      {checks.map((c, i) => (
        <li key={i} className="flex items-start gap-1.5 text-xs">
          {c.ok ? <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-[var(--wf-ok)]" /> : <XIcon className="mt-0.5 size-3.5 shrink-0 text-[var(--wf-bad)]" />}
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="text-[var(--wf-ink-2)]">{c.label}</span>
            {!c.ok && ("expected" in c || "actual" in c) ? (
              <span className="block text-[var(--wf-ink-3)]">
                expected <span className="wf-mono">{short(c.expected)}</span>, got <span className="wf-mono">{short(c.actual)}</span>
              </span>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  )
}

/** A walk or a run saved as a scenario: whether running it takes the same path, its checks and the server's notes. */
export function SavedScenarioReport({ saved, same, other, onOpen }: { saved: ScenarioSaved; same: string; other: string; onOpen?: (id: string) => void }) {
  const passed = saved.checks.filter((c) => c.ok).length
  return (
    <div className={cn("grid gap-1.5 rounded-md border p-2 text-xs", saved.reproduces ? "border-[color-mix(in_oklch,var(--wf-ok)_35%,transparent)]" : "border-[color-mix(in_oklch,var(--wf-warn)_45%,transparent)]")}>
      <span className="font-medium text-[var(--wf-ink)]">
        Saved "{saved.simulation.name}". {saved.reproduces ? same : other}
        {saved.checks.length ? ` ${passed}/${saved.checks.length} checks pass.` : ""}
      </span>
      <CheckList checks={saved.checks} />
      {saved.notes.map((n, i) => (
        <span key={i} className="text-[var(--wf-ink-3)] [overflow-wrap:anywhere]">
          {n}
        </span>
      ))}
      {onOpen ? (
        <Button type="button" size="xs" variant="outline" className="justify-self-start" onClick={() => onOpen(saved.simulation.id)}>
          Open in Scenarios
        </Button>
      ) : null}
    </div>
  )
}

/** One row of a run's path: when, which step, how it left. Time is said only when it moved. */
export function PathRow({ step, steps, children, className }: { step: SimulationStep; steps: SimulationStep[]; children?: React.ReactNode; className?: string }) {
  const moved = step.index === 0 || timeJump(steps, step.index) !== null
  return (
    <span className={cn("grid min-w-0 flex-1", className)}>
      {moved ? <span className="truncate text-[10.5px] text-[var(--wf-ink-3)] tabular-nums">{fmtStepTime(step.at)}</span> : null}
      <span className="flex min-w-0 items-center gap-2">
        {children}
        <span className="min-w-0 flex-1 truncate">
          {step.nodeName ?? step.nodeId}
          {step.workflow !== "simulated" ? <span className="text-[var(--wf-ink-3)]"> · {step.workflow}</span> : null}
        </span>
        {step.scripted ? <span aria-label="Answered by the scenario" title="Answered or set by the scenario" className="size-1.5 shrink-0 rounded-full bg-[var(--wf-accent)]" /> : null}
        <span className="shrink-0 text-[var(--wf-ink-3)]">{stepOutcome(step)}</span>
      </span>
    </span>
  )
}
