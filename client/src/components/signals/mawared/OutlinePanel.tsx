import * as React from "react"
import { CopyIcon, CornerDownRightIcon, CornerLeftUpIcon, MoveRightIcon, StickyNoteIcon } from "lucide-react"
import { toast } from "@/lib/toast"
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { PanelSection } from "./panels"
import { triggerCardId } from "./node-meta"
import { buildOutline, outlineText, stopText, type OutlineLine } from "./outline"
import { quietButtonClass } from "./styles"
import type { NodeTypeInfo, WorkflowDefinition } from "./workflows-api"
import { cn } from "@/lib/utils"

/*
 * The draft read top to bottom (outline.ts): what starts it, each step in
 * reading order with the sentence its card shows and the note under it, every
 * branch named and indented, loops said as "back to step N". Clicking a line
 * finds its step on the canvas, so the two views are one draft seen twice.
 */

const INDENT = 14

function Row({ line, selected, notes, onSelect }: { line: OutlineLine; selected: string | null; notes: boolean; onSelect: (id: string) => void }) {
  const pad = { paddingLeft: line.depth * INDENT }
  switch (line.kind) {
    case "trigger":
    case "interrupt":
    case "handler": {
      const body = (
        <span className="grid min-w-0 gap-0.5 text-left">
          <span className="wf-eyebrow text-[9.5px]">{line.title}</span>
          <span className="text-[12.5px] leading-[1.45] text-[var(--wf-ink)] [overflow-wrap:anywhere]">{line.text || line.id}</span>
        </span>
      )
      // A trigger has a card to find; interrupts and handlers are edited in Events.
      return line.kind === "trigger" ? (
        <li style={pad} className="pt-2 first:pt-0">
          <Button type="button" variant="ghost" onClick={() => onSelect(triggerCardId(line.id))} className={cn("h-auto w-full justify-start rounded px-1.5 py-1 font-normal whitespace-normal", quietButtonClass.replace("text-[var(--wf-ink-3)] ", ""))}>
            {body}
          </Button>
        </li>
      ) : (
        <li style={pad} className="px-1.5 pt-3 pb-1">
          {body}
        </li>
      )
    }
    case "step":
      return (
        <li style={pad}>
          <Button
            type="button"
            variant="ghost"
            aria-current={selected === line.nodeId || undefined}
            onClick={() => onSelect(line.nodeId)}
            className={cn(
              "h-auto w-full items-start justify-start gap-2 rounded px-1.5 py-1 text-left font-normal whitespace-normal",
              selected === line.nodeId ? "bg-[var(--wf-accent-soft)] hover:bg-[var(--wf-accent-soft)]" : quietButtonClass.replace("text-[var(--wf-ink-3)] ", ""),
            )}
          >
            <span className="wf-mono mt-px w-5 shrink-0 text-right text-[11px] text-[var(--wf-ink-3)] tabular-nums">{line.number}</span>
            <span className="grid min-w-0 gap-0.5">
              <span className="text-[12.5px] leading-[1.35] font-medium text-[var(--wf-ink)]">{line.title}</span>
              {line.text ? <span className="text-[12px] leading-[1.45] text-[var(--wf-ink-2)] [overflow-wrap:anywhere]">{line.text}</span> : <span className="text-[11px] text-[var(--wf-ink-3)]">{line.type}</span>}
              {notes && line.notes ? <span className="text-[11.5px] leading-[1.45] text-[var(--wf-ink-3)] [overflow-wrap:anywhere]">{line.notes}</span> : null}
            </span>
          </Button>
        </li>
      )
    case "branch":
      return (
        <li style={pad} className="flex items-center gap-1.5 px-1.5 pt-1 text-[11.5px]">
          <CornerDownRightIcon className="size-3 shrink-0 text-[var(--wf-ink-3)]" />
          <span className={cn("rounded px-1 py-px font-medium", line.error ? "bg-[color-mix(in_oklch,var(--wf-bad)_12%,transparent)] text-[var(--wf-bad)]" : "bg-[var(--wf-panel-2)] text-[var(--wf-ink-2)]")}>{line.label}</span>
        </li>
      )
    case "jump":
      return (
        <li style={pad}>
          <Button type="button" variant="ghost" onClick={() => onSelect(line.nodeId)} className={cn("h-auto w-full justify-start gap-1.5 rounded px-1.5 py-0.5 text-left text-[11.5px] font-normal whitespace-normal", quietButtonClass)}>
            {line.back ? <CornerLeftUpIcon className="size-3 shrink-0" /> : <MoveRightIcon className="size-3 shrink-0" />}
            <span>
              {line.back ? "back to" : "continues at"} <span className="wf-mono">{line.number}</span> {line.title}
            </span>
          </Button>
        </li>
      )
    case "stop":
      return (
        <li style={pad} className="px-1.5 py-0.5 text-[11.5px] text-[var(--wf-ink-3)]">
          {stopText(line.ports)}
        </li>
      )
  }
}

export function OutlinePanel({
  definition,
  nodeInfo,
  selected,
  onSelect,
}: {
  definition: WorkflowDefinition
  nodeInfo: Map<string, NodeTypeInfo>
  /** The step selected on the canvas, marked here too. */
  selected: string | null
  onSelect: (id: string) => void
}) {
  const lines = React.useMemo(() => buildOutline(definition, nodeInfo), [definition, nodeInfo])
  const [notes, setNotes] = React.useState(true)
  const steps = lines.filter((l) => l.kind === "step").length
  return (
    <PanelSection
      title={`Outline · ${steps} step${steps === 1 ? "" : "s"}`}
      hint="The flow read top to bottom: what starts it, each step in order, every branch under the step that makes it. Click a line to find it on the canvas."
      action={
        <span className="flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="xs" aria-pressed={notes} aria-label={notes ? "Hide the notes" : "Show the notes"} className={cn(quietButtonClass, notes && "text-[var(--wf-ink)]")} onClick={() => setNotes((v) => !v)}>
                <StickyNoteIcon className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{notes ? "Hide the notes" : "Show each step's note"}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label="Copy the outline as text"
                className={quietButtonClass}
                onClick={() => void navigator.clipboard.writeText(outlineText(lines)).then(() => toast.success("Outline copied"), () => toast.error("Could not copy the outline"))}
              >
                <CopyIcon className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Copy as text</TooltipContent>
          </Tooltip>
        </span>
      }
    >
      {lines.length === 0 ? <p className="text-xs text-[var(--wf-ink-3)]">Nothing to read yet: add a trigger and a step.</p> : null}
      <ol className="grid gap-0.5">
        {lines.map((line, i) => (
          <Row key={i} line={line} selected={selected} notes={notes} onSelect={onSelect} />
        ))}
      </ol>
    </PanelSection>
  )
}
