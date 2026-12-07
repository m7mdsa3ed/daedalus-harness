import * as React from "react"
import { ChevronRightIcon } from "lucide-react"
import { Button } from "./ui-compat"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui-compat"
import { CodeBlock } from "./CodeEditor"
import { Tip } from "./value-editors"
import type { StepGuide } from "./workflows-api"
import { cn } from "@/lib/utils"

const OPEN_KEY = "wf_step_guide_open"

/**
 * "How to use" box under a step's or trigger's title: why it exists, typical
 * uses and a worked example. Open or closed is remembered in this browser.
 * `onApply` replaces the settings with the example (one undo step).
 */
export function StepGuidePanel({ guide, onApply }: { guide: StepGuide; onApply?: () => void }) {
  const [open, setOpen] = React.useState(() => localStorage.getItem(OPEN_KEY) !== "0")
  const toggle = (v: boolean) => {
    setOpen(v)
    localStorage.setItem(OPEN_KEY, v ? "1" : "0")
  }
  const hasConfig = Object.keys(guide.example.config).length > 0
  return (
    <Collapsible open={open} onOpenChange={toggle} className="rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel-2)]">
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left">
        <ChevronRightIcon className={cn("size-3.5 text-[var(--wf-ink-3)] transition-transform", open && "rotate-90")} />
        <span className="wf-eyebrow">How to use</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-3 px-3 pb-3 text-xs leading-relaxed text-[var(--wf-ink-2)]">
        <p>{guide.why}</p>
        <div className="grid gap-1">
          <span className="font-medium text-[var(--wf-ink)]">Use it to</span>
          <ul className="grid list-disc gap-0.5 pl-4">
            {guide.useCases.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
        </div>
        <div className="grid gap-1.5">
          <div className="flex items-center gap-2">
            <span className="font-medium text-[var(--wf-ink)]">Example</span>
            {onApply && hasConfig ? (
              <Tip label="Replaces this card's settings with the example. Undo with Ctrl+Z.">
                <Button type="button" variant="outline" size="xs" className="ml-auto h-6 px-2 text-[11px]" onClick={onApply}>
                  Use this example
                </Button>
              </Tip>
            ) : null}
          </div>
          <p className="text-[var(--wf-ink-3)]">{guide.example.scenario}</p>
          {hasConfig ? <CodeBlock value={guide.example.config} className="text-[11px]" /> : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
