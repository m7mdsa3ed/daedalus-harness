/* ── A group's chips, and the mark every step wears ──
   Folded, a group of steps says what it holds with one chip per step, in the
   order they ran — the prototypes' `h.chips` (`public/prototypes/shared-thread.js`)
   — where it used to wear a stack of the *distinct* tools' icons. A stack of
   distinct icons is a legend: it cannot open into anything. A chip per step is
   the steps themselves, so opening the group flies each chip to its row and
   folding it flies the row's mark back (`useMarkMorph`, lib/morph.ts).

   That only reads as one thing when the chip and the row's mark are the same
   mark, so the choice of glyph and tint lives here once (`useToolMark`) and
   both draw from it. A leaf: nothing here recurses into a row. */
import * as React from "react"
import { BrainIcon, ListTodoIcon, SparklesIcon, WrenchIcon } from "lucide-react"

import { KIND_CHIPS, KIND_COLORS, KIND_ICONS, mcpTint } from "@/components/tool-parts"
import { harnessMark as harnessMarkOf } from "@/components/tool-views/harness"
import { useMcpMark } from "@/components/tool-views/mcp"
import type { ToolItem } from "@/lib/store"
import { toolHeading, toolKindOf, toolViewOf } from "@/lib/tools"
import { cn } from "@/lib/utils"

export interface ToolMark {
  Icon: React.ComponentType<{ className?: string }>
  /** The glyph's colour. */
  accent: string
  /** The tinted tile behind it. */
  chip: string
}

/** The mark a call wears wherever it is drawn: its server's logo for an MCP
    call the library knows, the act's own glyph for the harness's tools, a
    checklist, a sparkle for a skill, else its kind's. */
export function useToolMark(item: ToolItem): ToolMark {
  const mcpMark = useMcpMark(item)
  return React.useMemo(() => {
    const kind = toolKindOf(item)
    const view = toolViewOf(item)
    const harness = view === "harness" ? harnessMarkOf(item) : null
    const integration = toolHeading(item).integration
    const colour = view === "websearch" ? "search" : kind
    if (harness) return { Icon: harness.Icon, accent: harness.accent, chip: harness.chip }
    const Icon = mcpMark ?? (view === "todos" ? ListTodoIcon : view === "skill" ? SparklesIcon : (KIND_ICONS[kind] ?? WrenchIcon))
    if (view === "todos") return { Icon, accent: "text-primary", chip: integration ? mcpTint(integration.server).wash : "bg-primary/12" }
    if (view === "skill") return { Icon, accent: "text-step-tool", chip: integration ? mcpTint(integration.server).wash : "bg-step-tool/12" }
    return {
      Icon,
      accent: KIND_COLORS[colour] ?? KIND_COLORS.other,
      chip: integration ? mcpTint(integration.server).wash : (KIND_CHIPS[colour] ?? KIND_CHIPS.other),
    }
  }, [item, mcpMark])
}

/* The prototypes' `.th-kind`: an 18px tile with a soft corner, 12px glyph. */
/* The tile a step row's mark is too (step-row.tsx): one size, one corner, so a
   chip flying to its row changes nothing but its place. */
const CHIP = "relative grid size-5 shrink-0 place-items-center rounded-[6px] transition-colors duration-300"
/** Chips past this many fold into a count; past NARROW on a narrow panel. */
const WIDE = 8
const NARROW = 4

function ToolChip({ item, index, fresh }: { item: ToolItem; index: number; fresh: boolean }) {
  const mark = useToolMark(item)
  const live = item.status === "in_progress" || item.status === "pending"
  return (
    <span
      data-mark-chip={item.id}
      title={item.title}
      className={cn(
        CHIP,
        index >= NARROW && "hidden @panel-sm:grid",
        item.status === "failed" ? "bg-destructive/10 text-destructive" : cn(mark.chip, mark.accent),
        live && "harness-chip-live",
        fresh && "harness-mark-in"
      )}
    >
      <mark.Icon className="step-glyph size-3" />
    </span>
  )
}

export type ChipStep = ToolItem | { kind: "thought"; id: string }

/** One chip per step, in order. Decorative to a screen reader: the sentence
    beside it counts the same steps in words. */
export function RunChips({ steps, max = WIDE }: { steps: ChipStep[]; max?: number }) {
  /* A step that joins a folded group is a chip that pops in beside the others,
     not one that was always there: the chips this header mounted with are the
     group as it stood, and every later one is news. */
  const seen = React.useRef<Set<string> | null>(null)
  if (seen.current === null) seen.current = new Set(steps.map((step) => step.id))
  const known = seen.current
  React.useEffect(() => {
    for (const step of steps) known.add(step.id)
  })
  if (steps.length === 0) return null
  const shown = steps.slice(0, max)
  const narrow = Math.min(NARROW, max)
  const past = steps.length - shown.length
  const pastNarrow = steps.length - Math.min(narrow, steps.length)
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-[3px]">
      {shown.map((step, index) =>
        step.kind === "tool" ? (
          <ToolChip key={step.id} item={step} index={index} fresh={!known.has(step.id)} />
        ) : (
          <span
            key={step.id}
            data-mark-chip={step.id}
            title="Thinking"
            className={cn(CHIP, index >= NARROW && "hidden @panel-sm:grid", KIND_CHIPS.think, KIND_COLORS.think, !known.has(step.id) && "harness-mark-in")}
          >
            <BrainIcon className="size-3" />
          </span>
        )
      )}
      {pastNarrow > 0 && (
        <span className={cn("px-0.5 text-3xs font-medium tabular-nums text-muted-foreground", past > 0 ? "" : "@panel-sm:hidden")}>
          <span className="@panel-sm:hidden">+{pastNarrow}</span>
          {past > 0 && <span className="hidden @panel-sm:inline">+{past}</span>}
        </span>
      )}
    </span>
  )
}

/** The one mark an open group wears where its chips stood: the chips have
    become the rows under it, and the rail drops from this. */
export function GroupMark({ icon: Icon, live }: { icon: React.ComponentType<{ className?: string }>; live?: boolean }) {
  return (
    <span aria-hidden className={cn(CHIP, live ? "bg-primary/12 text-primary" : "bg-foreground/[0.06] text-muted-foreground")}>
      <Icon className="size-3" />
    </span>
  )
}
